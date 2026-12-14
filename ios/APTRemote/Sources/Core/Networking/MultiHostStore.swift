import Foundation
import Observation

public enum RefreshReason: String, Sendable {
    case coldStart
    case manual
    case timer
    case foreground
    case mutation
}

public struct AggregatedDecisionItem: Identifiable, Sendable, Equatable {
    public var id: String { "\(hostId.uuidString)::\(decision.id)" }
    public let hostId: UUID
    public let hostName: String
    public let hostRole: RemoteRole
    public let decision: RemoteDecisionDTO
}

public struct AggregatedTaskItem: Identifiable, Sendable, Equatable {
    public var id: String { "\(hostId.uuidString)::\(task.taskKey)" }
    public let hostId: UUID
    public let hostName: String
    public let hostRole: RemoteRole
    public let lsOnline: Bool
    public let task: RemoteTaskDTO
}

public struct AggregatedProjectItem: Identifiable, Sendable, Equatable {
    public var id: String { "\(hostId.uuidString)::\(project.scopeKey)" }
    public let hostId: UUID
    public let hostName: String
    public let hostRole: RemoteRole
    public let lsOnline: Bool
    public let project: ProjectSummaryDTO
}

public struct WorkingThreadItem: Identifiable, Sendable, Equatable {
    public var id: String { "\(hostId.uuidString)::\(thread.threadId)" }
    public let hostId: UUID
    public let hostName: String
    public let scopeKey: String
    public let coordinatorId: String
    public let projectName: String
    public let thread: TaskThreadRefDTO
}

private enum HostPollOutcome: Sendable {
    case success(
        summary: HostSummaryResponse,
        decisions: DecisionsResponse,
        tasks: TasksListResponse,
        latencyMs: Int
    )
    case failure(APTRemoteError)
}

@MainActor
@Observable
public final class MultiHostStore {
    public static let activeHostStorageKey = "apt.remote.activeHostId"
    public static let showAllHostsStorageKey = "apt.remote.showAllHostsSummary"
    public static let unreachableFailureThreshold = 2

    public private(set) var hosts: [HostProfile] = []
    public private(set) var snapshotsByHostId: [UUID: HostRuntimeSnapshot] = [:]
    public private(set) var decisionsByHostId: [UUID: [RemoteDecisionDTO]] = [:]
    public private(set) var tasksByHostId: [UUID: [RemoteTaskDTO]] = [:]
    public private(set) var lastPollErrorByHostId: [UUID: APTRemoteError] = [:]
    public private(set) var consecutiveFailureCountByHostId: [UUID: Int] = [:]
    public private(set) var cooldownUntilByHostId: [UUID: Date] = [:]
    public private(set) var unauthorizedHostIds: Set<UUID> = []

    public var activeHostId: UUID? {
        didSet {
            if let activeHostId {
                userDefaults.set(activeHostId.uuidString, forKey: Self.activeHostStorageKey)
            } else {
                userDefaults.removeObject(forKey: Self.activeHostStorageKey)
            }
        }
    }
    public var showAllHostsSummary: Bool = false {
        didSet {
            userDefaults.set(showAllHostsSummary, forKey: Self.showAllHostsStorageKey)
        }
    }
    public var activeScopeKey: String?
    public var activeCoordinatorId: String?
    public var isRefreshing: Bool = false

    public let client: APTRemoteClientProtocol
    public let tokenVault: TokenVaultProtocol
    public let cacheStore: NonSensitiveSWRStore
    public let idempotencyManager: IdempotencyKeyManager
    private let perHostTimeout: Duration
    private let userDefaults: UserDefaults

    private var pollingTask: Task<Void, Never>?

    public init(
        client: APTRemoteClientProtocol = APTRemoteClient(),
        tokenVault: TokenVaultProtocol = KeychainTokenVault(),
        cacheStore: NonSensitiveSWRStore = NonSensitiveSWRStore(),
        idempotencyManager: IdempotencyKeyManager = IdempotencyKeyManager(),
        perHostTimeout: Duration = .seconds(10),
        userDefaults: UserDefaults = .standard
    ) {
        self.client = client
        self.tokenVault = tokenVault
        self.cacheStore = cacheStore
        self.idempotencyManager = idempotencyManager
        self.perHostTimeout = perHostTimeout
        self.userDefaults = userDefaults
        self.showAllHostsSummary = userDefaults.bool(forKey: Self.showAllHostsStorageKey)
        if let rawId = userDefaults.string(forKey: Self.activeHostStorageKey),
           let parsed = UUID(uuidString: rawId) {
            self.activeHostId = parsed
        }
    }

    // MARK: - Computed Aggregations & Single-Host Strict Isolation

    public var activeHost: HostProfile? {
        if let activeHostId, let hit = hosts.first(where: { $0.id == activeHostId }) {
            return hit
        }
        return hosts.first
    }

    public var activeHostSnapshot: HostRuntimeSnapshot? {
        guard let host = activeHost else { return nil }
        return snapshotsByHostId[host.id]
    }

    public var activeHostDecisions: [AggregatedDecisionItem] {
        guard let host = activeHost else { return [] }
        return (decisionsByHostId[host.id] ?? []).map {
            AggregatedDecisionItem(hostId: host.id, hostName: host.name, hostRole: host.role, decision: $0)
        }
    }

    public var activeHostPendingDecisionCount: Int {
        activeHostDecisions.count
    }

    public var activeHostProjects: [AggregatedProjectItem] {
        guard let host = activeHost else { return [] }
        let snap = snapshotsByHostId[host.id]
        let lsOnline = snap?.lsOnline ?? false
        return (snap?.projects ?? []).map {
            AggregatedProjectItem(hostId: host.id, hostName: host.name, hostRole: host.role, lsOnline: lsOnline, project: $0)
        }
    }

    public var activeHostTasks: [AggregatedTaskItem] {
        guard let host = activeHost else { return [] }
        let lsOnline = snapshotsByHostId[host.id]?.lsOnline ?? false
        return (tasksByHostId[host.id] ?? []).map {
            AggregatedTaskItem(hostId: host.id, hostName: host.name, hostRole: host.role, lsOnline: lsOnline, task: $0)
        }
    }

    public var activeHostActiveTaskCount: Int {
        activeHostTasks.filter { $0.task.status == .active || $0.task.status == .blocked }.count
    }

    public var activeHostWorkingThreads: [WorkingThreadItem] {
        guard let host = activeHost else { return [] }
        var seen = Set<String>()
        var result: [WorkingThreadItem] = []
        for task in tasksByHostId[host.id] ?? [] {
            for th in task.threads ?? [] where !th.archived {
                guard !seen.contains(th.threadId) else { continue }
                let isLive = th.runState == "RUN_STATE_RUNNING"
                    || th.runState == "RUN_STATE_WAITING_FOR_USER"
                if isLive {
                    seen.insert(th.threadId)
                    result.append(
                        WorkingThreadItem(
                            hostId: host.id,
                            hostName: host.name,
                            scopeKey: task.scopeKey,
                            coordinatorId: task.coordinatorId,
                            projectName: task.projectName,
                            thread: th
                        )
                    )
                }
            }
        }
        return result
    }

    public var activeHostIsCoordinatorRunning: Bool {
        activeHostSnapshot?.projects.contains { $0.coordinatorLive?.isRunning == true } ?? false
    }

    public var displayedDecisions: [AggregatedDecisionItem] {
        showAllHostsSummary ? aggregatedDecisions : activeHostDecisions
    }

    public var displayedProjects: [AggregatedProjectItem] {
        showAllHostsSummary ? aggregatedProjects : activeHostProjects
    }

    public var displayedTasks: [AggregatedTaskItem] {
        showAllHostsSummary ? aggregatedTasks : activeHostTasks
    }

    public var displayedPendingDecisionsCount: Int {
        showAllHostsSummary ? totalPendingDecisionsCount : activeHostPendingDecisionCount
    }

    public var displayedActiveTasksCount: Int {
        showAllHostsSummary ? totalActiveTasksCount : activeHostActiveTaskCount
    }

    public var aggregatedDecisions: [AggregatedDecisionItem] {
        hosts.flatMap { host in
            (decisionsByHostId[host.id] ?? []).map {
                AggregatedDecisionItem(hostId: host.id, hostName: host.name, hostRole: host.role, decision: $0)
            }
        }
    }

    public var aggregatedTasks: [AggregatedTaskItem] {
        hosts.flatMap { host in
            let lsOnline = snapshotsByHostId[host.id]?.lsOnline ?? false
            return (tasksByHostId[host.id] ?? []).map {
                AggregatedTaskItem(hostId: host.id, hostName: host.name, hostRole: host.role, lsOnline: lsOnline, task: $0)
            }
        }
    }

    public var aggregatedProjects: [AggregatedProjectItem] {
        hosts.flatMap { host in
            let snap = snapshotsByHostId[host.id]
            let lsOnline = snap?.lsOnline ?? false
            return (snap?.projects ?? []).map {
                AggregatedProjectItem(hostId: host.id, hostName: host.name, hostRole: host.role, lsOnline: lsOnline, project: $0)
            }
        }
    }

    public var totalPendingDecisionsCount: Int {
        aggregatedDecisions.count
    }

    public var totalActiveTasksCount: Int {
        aggregatedTasks.filter { $0.task.status == .active || $0.task.status == .blocked }.count
    }

    public var isAnyCoordinatorRunning: Bool {
        snapshotsByHostId.values.contains { snap in
            snap.projects.contains { $0.coordinatorLive?.isRunning == true }
        }
    }

    public func isHostInCooldown(_ hostId: UUID, now: Date = Date()) -> Bool {
        if let until = cooldownUntilByHostId[hostId] {
            return now < until
        }
        return false
    }

    public func cooldownRemainingSeconds(for hostId: UUID, now: Date = Date()) -> Int {
        guard let until = cooldownUntilByHostId[hostId], now < until else { return 0 }
        return max(1, Int(ceil(until.timeIntervalSince(now))))
    }

    public func consecutiveFailureCount(for hostId: UUID) -> Int {
        consecutiveFailureCountByHostId[hostId] ?? 0
    }

    // MARK: - Lifecycle & SWR Hydration

    public func hydrateFromSWR() {
        let loadedHosts = cacheStore.loadHosts()
        let loadedSnaps = cacheStore.loadSnapshots()
        self.hosts = loadedHosts
        self.snapshotsByHostId = loadedSnaps.mapValues { snap in
            HostRuntimeSnapshot(
                hostId: snap.hostId,
                hostName: snap.hostName,
                status: .syncing,
                lsOnline: snap.lsOnline,
                apiRevision: snap.apiRevision,
                role: snap.role,
                latencyMs: snap.latencyMs,
                lastSyncedAt: snap.lastSyncedAt,
                cooldownUntil: nil,
                errorMessage: nil,
                projectCount: snap.projectCount,
                activeThreadCount: snap.activeThreadCount,
                runningThreadCount: snap.runningThreadCount,
                pendingDecisionCount: snap.pendingDecisionCount,
                openTodoCount: snap.openTodoCount,
                projects: snap.projects
            )
        }
        if let persistedId = activeHostId, loadedHosts.contains(where: { $0.id == persistedId }) {
            // Keep persisted activeHostId
        } else if let rawId = userDefaults.string(forKey: Self.activeHostStorageKey),
                  let savedUUID = UUID(uuidString: rawId),
                  loadedHosts.contains(where: { $0.id == savedUUID }) {
            activeHostId = savedUUID
        } else {
            activeHostId = loadedHosts.first?.id
        }
        ensureActiveScopeSelection()
    }

    public func selectHost(_ hostId: UUID) {
        guard hosts.contains(where: { $0.id == hostId }) else { return }
        activeHostId = hostId
        activeScopeKey = nil
        activeCoordinatorId = nil
        ensureActiveScopeSelection()
    }

    public func ensureActiveScopeSelection() {
        guard let host = activeHost else {
            activeScopeKey = nil
            activeCoordinatorId = nil
            return
        }
        let projects = snapshotsByHostId[host.id]?.projects ?? []
        if let currentScope = activeScopeKey,
           let matched = projects.first(where: { $0.scopeKey == currentScope }) {
            if !matched.coordinatorId.isEmpty {
                activeCoordinatorId = matched.coordinatorId
            }
            return
        }
        if let firstProj = projects.first {
            activeScopeKey = firstProj.scopeKey
            activeCoordinatorId = firstProj.coordinatorId
        }
    }

    public func selectScope(hostId: UUID, scopeKey: String, coordinatorId: String) {
        activeHostId = hostId
        activeScopeKey = scopeKey
        activeCoordinatorId = coordinatorId
    }

    // MARK: - Pairing & Host Management

    @discardableResult
    public func pairWithHost(
        originURL: URL,
        pairToken: String?,
        shortCode: String?,
        fallbackHostName: String?,
        deviceName: String,
        replacingHostId: UUID? = nil
    ) async throws -> HostProfile {
        let req = RedeemPairingRequest(
            pairToken: pairToken,
            shortCode: shortCode,
            pairId: nil,
            deviceName: deviceName.isEmpty ? "APT iPhone" : deviceName
        )
        let redeemed = try await client.redeemPairing(origin: originURL, request: req)
        let canonicalOrigin = OriginSecurityPolicy.canonicalOriginString(originURL)
        let resolvedId = replacingHostId
            ?? hosts.first(where: { $0.origin == canonicalOrigin })?.id
            ?? UUID()

        try tokenVault.saveToken(redeemed.token, for: resolvedId)

        let profile = HostProfile(
            id: resolvedId,
            name: redeemed.hostName.isEmpty ? (fallbackHostName ?? originURL.host ?? "APT Host") : redeemed.hostName,
            origin: canonicalOrigin,
            role: redeemed.role,
            deviceId: redeemed.device.id,
            apiRevision: redeemed.apiRev,
            pairedAt: Date()
        )

        if let idx = hosts.firstIndex(where: { $0.id == resolvedId }) {
            hosts[idx] = profile
        } else {
            hosts.append(profile)
        }
        unauthorizedHostIds.remove(resolvedId)
        cooldownUntilByHostId.removeValue(forKey: resolvedId)
        lastPollErrorByHostId.removeValue(forKey: resolvedId)
        consecutiveFailureCountByHostId.removeValue(forKey: resolvedId)
        activeHostId = resolvedId
        cacheStore.saveHosts(hosts)

        await refreshSingleHost(profile)
        ensureActiveScopeSelection()
        return profile
    }

    public func renameHost(_ hostId: UUID, to newName: String) {
        let clean = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let idx = hosts.firstIndex(where: { $0.id == hostId }) else { return }
        hosts[idx].name = clean
        cacheStore.saveHosts(hosts)
    }

    public func removeHostLocally(_ hostId: UUID) {
        try? tokenVault.deleteToken(for: hostId)
        hosts.removeAll { $0.id == hostId }
        snapshotsByHostId.removeValue(forKey: hostId)
        decisionsByHostId.removeValue(forKey: hostId)
        tasksByHostId.removeValue(forKey: hostId)
        cooldownUntilByHostId.removeValue(forKey: hostId)
        lastPollErrorByHostId.removeValue(forKey: hostId)
        consecutiveFailureCountByHostId.removeValue(forKey: hostId)
        unauthorizedHostIds.remove(hostId)
        if activeHostId == hostId {
            activeHostId = hosts.first?.id
            activeScopeKey = nil
            activeCoordinatorId = nil
            ensureActiveScopeSelection()
        }
        cacheStore.saveHosts(hosts)
        cacheStore.saveMetadataSnapshots(snapshotsByHostId)
    }

    public func markHostUnauthorized(_ hostId: UUID, message: String? = nil) {
        unauthorizedHostIds.insert(hostId)
        if let prev = snapshotsByHostId[hostId] {
            snapshotsByHostId[hostId] = HostRuntimeSnapshot(
                hostId: prev.hostId,
                hostName: prev.hostName,
                status: .unauthorized,
                lsOnline: false,
                apiRevision: prev.apiRevision,
                role: prev.role,
                latencyMs: prev.latencyMs,
                lastSyncedAt: prev.lastSyncedAt,
                cooldownUntil: nil,
                errorMessage: message ?? "授权已失效或过期，请重新扫码配对",
                projectCount: prev.projectCount,
                activeThreadCount: prev.activeThreadCount,
                runningThreadCount: prev.runningThreadCount,
                pendingDecisionCount: prev.pendingDecisionCount,
                openTodoCount: prev.openTodoCount,
                projects: prev.projects
            )
            cacheStore.saveMetadataSnapshots(snapshotsByHostId)
        }
    }

    // MARK: - Concurrent Multi-Host Aggregation (withTaskGroup + 10.0s Timeout + 2-Failure Debounce + SWR)

    public func refreshAllHosts(reason: RefreshReason) async {
        let now = Date()
        let targets = hosts.filter { !isHostInCooldown($0.id, now: now) && !unauthorizedHostIds.contains($0.id) }
        guard !targets.isEmpty else { return }

        isRefreshing = true
        defer { isRefreshing = false }

        let clientRef = client
        let timeout = perHostTimeout
        await withTaskGroup(of: (UUID, HostPollOutcome).self) { group in
            for host in targets {
                group.addTask {
                    let outcome = await Self.fetchSingleHostWithTimeout(
                        host: host,
                        client: clientRef,
                        timeout: timeout
                    )
                    return (host.id, outcome)
                }
            }
            for await (hostId, outcome) in group {
                applyOutcome(outcome, for: hostId)
            }
        }
        ensureActiveScopeSelection()
        cacheStore.saveMetadataSnapshots(snapshotsByHostId)
    }

    public func refreshSingleHost(_ host: HostProfile) async {
        let outcome = await Self.fetchSingleHostWithTimeout(host: host, client: client, timeout: perHostTimeout)
        applyOutcome(outcome, for: host.id)
        ensureActiveScopeSelection()
        cacheStore.saveMetadataSnapshots(snapshotsByHostId)
    }

    private nonisolated static func timeoutSecondsValue(_ timeout: Duration) -> Int {
        let secs = Int(timeout.components.seconds)
        let extra = timeout.components.attoseconds >= 500_000_000_000_000_000 ? 1 : 0
        return max(1, secs + extra)
    }

    private nonisolated static func fetchSingleHostWithTimeout(
        host: HostProfile,
        client: APTRemoteClientProtocol,
        timeout: Duration
    ) async -> HostPollOutcome {
        let timeoutSec = timeoutSecondsValue(timeout)
        return await withTaskGroup(of: HostPollOutcome.self) { race in
            race.addTask {
                do {
                    let started = ContinuousClock.now
                    async let summary = client.fetchSummary(host: host)
                    async let decisions = client.fetchDecisions(host: host, scopeKey: nil, coordinatorId: nil)
                    async let tasks = client.fetchTasks(
                        host: host,
                        scopeKey: nil,
                        coordinatorId: nil,
                        status: nil,
                        includeArchived: false,
                        includeThreads: true,
                        taskId: nil
                    )
                    let (sum, decs, tks) = try await (summary, decisions, tasks)
                    let elapsed = started.duration(to: .now)
                    let latencyMs = Int(elapsed.components.seconds * 1000)
                        + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
                    return .success(summary: sum, decisions: decs, tasks: tks, latencyMs: max(1, latencyMs))
                } catch let err as APTRemoteError {
                    return .failure(err)
                } catch {
                    return .failure(.transport(error.localizedDescription))
                }
            }
            race.addTask {
                try? await Task.sleep(for: timeout)
                return .failure(.timeout(seconds: timeoutSec))
            }
            let first = await race.next() ?? .failure(.timeout(seconds: timeoutSec))
            race.cancelAll()
            return first
        }
    }

    private func applyOutcome(_ outcome: HostPollOutcome, for hostId: UUID) {
        guard let host = hosts.first(where: { $0.id == hostId }) else { return }
        let prev = snapshotsByHostId[hostId]

        switch outcome {
        case .success(let sum, let decs, let tks, let latencyMs):
            consecutiveFailureCountByHostId[hostId] = 0
            lastPollErrorByHostId.removeValue(forKey: hostId)
            cooldownUntilByHostId.removeValue(forKey: hostId)
            unauthorizedHostIds.remove(hostId)
            decisionsByHostId[hostId] = decs.decisions
            tasksByHostId[hostId] = tks.tasks

            let status: HostConnectionStatus = sum.lsOnline ? .online : .lsOffline
            snapshotsByHostId[hostId] = HostRuntimeSnapshot(
                hostId: hostId,
                hostName: sum.hostName.isEmpty ? host.name : sum.hostName,
                status: status,
                lsOnline: sum.lsOnline,
                apiRevision: sum.apiRevision,
                role: host.role,
                latencyMs: latencyMs,
                lastSyncedAt: Date(),
                cooldownUntil: nil,
                errorMessage: nil,
                projectCount: sum.projectCount,
                activeThreadCount: sum.activeThreadCount,
                runningThreadCount: sum.runningThreadCount,
                pendingDecisionCount: decs.decisions.count,
                openTodoCount: sum.openTodoCount,
                projects: sum.projects
            )

        case .failure(let error):
            lastPollErrorByHostId[hostId] = error
            switch error {
            case .unauthorized(_, let msg):
                consecutiveFailureCountByHostId[hostId] = (consecutiveFailureCountByHostId[hostId] ?? 0) + 1
                markHostUnauthorized(hostId, message: msg)
            case .rateLimited(let retryAfterSec, let msg):
                let cooldownSeconds = TimeInterval(max(retryAfterSec, 10))
                let until = Date().addingTimeInterval(cooldownSeconds)
                cooldownUntilByHostId[hostId] = until
                snapshotsByHostId[hostId] = HostRuntimeSnapshot(
                    hostId: hostId,
                    hostName: prev?.hostName ?? host.name,
                    status: .rateLimited,
                    lsOnline: prev?.lsOnline ?? false,
                    apiRevision: prev?.apiRevision ?? host.apiRevision,
                    role: host.role,
                    latencyMs: prev?.latencyMs,
                    lastSyncedAt: prev?.lastSyncedAt,
                    cooldownUntil: until,
                    errorMessage: msg,
                    projectCount: prev?.projectCount ?? 0,
                    activeThreadCount: prev?.activeThreadCount ?? 0,
                    runningThreadCount: prev?.runningThreadCount ?? 0,
                    pendingDecisionCount: prev?.pendingDecisionCount ?? 0,
                    openTodoCount: prev?.openTodoCount ?? 0,
                    projects: prev?.projects ?? []
                )
            default:
                let failureCount = (consecutiveFailureCountByHostId[hostId] ?? 0) + 1
                consecutiveFailureCountByHostId[hostId] = failureCount
                if failureCount < Self.unreachableFailureThreshold {
                    // 单次瞬时超时/抖动：保留上一次健康快照与在线状态，不立刻变红或弹出「暂时不可达」
                    if prev == nil {
                        snapshotsByHostId[hostId] = HostRuntimeSnapshot(
                            hostId: hostId,
                            hostName: host.name,
                            status: .syncing,
                            lsOnline: true,
                            apiRevision: host.apiRevision,
                            role: host.role,
                            latencyMs: nil,
                            lastSyncedAt: nil,
                            cooldownUntil: nil,
                            errorMessage: nil,
                            projectCount: 0,
                            activeThreadCount: 0,
                            runningThreadCount: 0,
                            pendingDecisionCount: 0,
                            openTodoCount: 0,
                            projects: []
                        )
                    }
                    return
                }
                // 连续 >= 2 次失败：标记 .unreachable 并保留之前已同步的 SWR projects/元数据，不抹白页面
                snapshotsByHostId[hostId] = HostRuntimeSnapshot(
                    hostId: hostId,
                    hostName: prev?.hostName ?? host.name,
                    status: .unreachable,
                    lsOnline: false,
                    apiRevision: prev?.apiRevision ?? host.apiRevision,
                    role: host.role,
                    latencyMs: nil,
                    lastSyncedAt: prev?.lastSyncedAt,
                    cooldownUntil: nil,
                    errorMessage: error.localizedDescription,
                    projectCount: prev?.projectCount ?? 0,
                    activeThreadCount: prev?.activeThreadCount ?? 0,
                    runningThreadCount: prev?.runningThreadCount ?? 0,
                    pendingDecisionCount: prev?.pendingDecisionCount ?? 0,
                    openTodoCount: prev?.openTodoCount ?? 0,
                    projects: prev?.projects ?? []
                )
            }
        }
    }

    // MARK: - Foreground Adaptive Polling

    public static func adaptivePollingIntervalSeconds(
        destination: RootDestination,
        isAnyCoordinatorRunning: Bool,
        hasRunningThreads: Bool,
        hasTransientFailure: Bool = false,
        hasUnreachableHost: Bool = false
    ) -> Double {
        let base: Double
        switch destination {
        case .board:
            // 让渡 300 req/min 限流配额给 WKWebView /api/state
            return 30
        case .chat:
            // 对话页主体刷新由页面请求驱动，全局三联轮询降频为 12s(运行)/18s(空闲) 减轻 DERP 压力
            base = isAnyCoordinatorRunning ? 12 : 18
        case .inbox, .tasks:
            base = (hasRunningThreads || isAnyCoordinatorRunning) ? 8 : 18
        }
        if hasTransientFailure {
            return min(base, 6)
        }
        if hasUnreachableHost && !isAnyCoordinatorRunning && !hasRunningThreads {
            return min(30, base * 1.5)
        }
        return base
    }

    public func startAdaptivePolling(
        destinationProvider: @escaping @MainActor @Sendable () -> RootDestination,
        isActiveProvider: @escaping @MainActor @Sendable () -> Bool
    ) {
        pollingTask?.cancel()
        pollingTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let isAppActive = isActiveProvider()
                if !isAppActive {
                    return
                }
                let dest = destinationProvider()
                let hasRunningThreads = self.snapshotsByHostId.values.contains { $0.runningThreadCount > 0 }
                let hasTransientFailure = self.consecutiveFailureCountByHostId.values.contains {
                    $0 > 0 && $0 < Self.unreachableFailureThreshold
                }
                let hasUnreachableHost = self.snapshotsByHostId.values.contains { $0.status == .unreachable }
                let intervalSec = Self.adaptivePollingIntervalSeconds(
                    destination: dest,
                    isAnyCoordinatorRunning: self.isAnyCoordinatorRunning,
                    hasRunningThreads: hasRunningThreads,
                    hasTransientFailure: hasTransientFailure,
                    hasUnreachableHost: hasUnreachableHost
                )
                try? await Task.sleep(for: .seconds(intervalSec))
                if Task.isCancelled || !isActiveProvider() { return }
                await self.refreshAllHosts(reason: .timer)
            }
        }
    }

    public func stopPolling() {
        pollingTask?.cancel()
        pollingTask = nil
    }

    // MARK: - Mutating Actions

    public func resolveDecision(
        host: HostProfile,
        decision: RemoteDecisionDTO,
        option: DecisionOptionDTO?,
        customMessage: String? = nil
    ) async throws {
        let req = DecisionResolveRequest(
            decisionId: decision.source == "auto" ? nil : decision.id,
            optionId: option?.id,
            action: customMessage != nil ? "custom_reply" : option?.action,
            message: option?.message,
            customMessage: customMessage,
            label: option?.label,
            title: decision.title,
            summary: decision.summary,
            threadId: decision.threadId,
            autoKind: decision.autoKind,
            lastCommit: decision.lastCommit,
            workspaceKey: decision.scopeKey,
            coordinatorId: decision.coordinatorId
        )
        do {
            _ = try await client.resolveDecision(host: host, request: req)
            await refreshSingleHost(host)
        } catch let err as APTRemoteError {
            if case .unauthorized(_, let msg) = err {
                markHostUnauthorized(host.id, message: msg)
            }
            throw err
        }
    }

    public func createTask(
        host: HostProfile,
        scopeKey: String,
        coordinatorId: String,
        title: String,
        issueRef: String?,
        labels: [String]?,
        summary: String?
    ) async throws -> RemoteTaskDTO? {
        let req = TaskActionRequest(
            action: .create,
            workspaceKey: scopeKey,
            coordinatorId: coordinatorId,
            title: title,
            issueRef: issueRef,
            labels: labels,
            summary: summary
        )
        let res = try await client.performTaskAction(host: host, request: req)
        await refreshSingleHost(host)
        return res.task
    }

    public func dispatchThread(host: HostProfile, request: DispatchThreadRequest) async throws -> DispatchThreadResponse {
        do {
            let res = try await client.dispatchThread(host: host, request: request)
            await refreshSingleHost(host)
            return res
        } catch let err as APTRemoteError {
            if case .unauthorized(_, let msg) = err {
                markHostUnauthorized(host.id, message: msg)
            }
            throw err
        }
    }
}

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
    case cancelled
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
    public private(set) var unreachableBackoffUntilByHostId: [UUID: Date] = [:]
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
    private let diagnosticsStore: ClientDiagnosticsStore
    private let perHostTimeout: Duration
    private let userDefaults: UserDefaults

    private var pollingTask: Task<Void, Never>?
    private var inFlightRefreshTask: Task<Void, Never>?
    private var inFlightRefreshReason: RefreshReason?
    private var hostGenerationById: [UUID: Int] = [:]

    public init(
        client: APTRemoteClientProtocol = APTRemoteClient(),
        tokenVault: TokenVaultProtocol = KeychainTokenVault(),
        cacheStore: NonSensitiveSWRStore = NonSensitiveSWRStore(),
        idempotencyManager: IdempotencyKeyManager = IdempotencyKeyManager(),
        perHostTimeout: Duration = .seconds(10),
        userDefaults: UserDefaults = .standard,
        diagnosticsStore: ClientDiagnosticsStore = .shared
    ) {
        self.client = client
        self.tokenVault = tokenVault
        self.cacheStore = cacheStore
        self.idempotencyManager = idempotencyManager
        self.perHostTimeout = perHostTimeout
        self.userDefaults = userDefaults
        self.diagnosticsStore = diagnosticsStore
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
            snap.status != .unreachable
                && snap.status != .unauthorized
                && snap.projects.contains { $0.coordinatorLive?.isRunning == true }
        }
    }

    public var hasAnyReachableRunningThreads: Bool {
        snapshotsByHostId.values.contains { snap in
            snap.status != .unreachable
                && snap.status != .unauthorized
                && (snap.runningThreadCount > 0 || snap.projects.contains { $0.runningThreadCount > 0 })
        }
    }

    public func isHostInUnreachableBackoff(_ hostId: UUID, now: Date = Date()) -> Bool {
        if let until = unreachableBackoffUntilByHostId[hostId] {
            return now < until
        }
        return false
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

    public func makeDiagnosticHostSummary(for host: HostProfile) -> DiagnosticHostSummary {
        let snap = snapshotsByHostId[host.id]
        let parsedOrigin = URL(string: host.origin)
        let scheme = parsedOrigin?.scheme?.lowercased() ?? "unknown"
        let parsedHostName = parsedOrigin?.host ?? ""
        let isLoopback = OriginSecurityPolicy.isLoopbackHost(parsedHostName)
        return DiagnosticHostSummary(
            hostHash: DiagnosticScrubber.hostHash(for: host.origin),
            originScheme: scheme,
            isLoopbackOrigin: isLoopback,
            role: host.role.rawValue,
            connectionStatus: snap?.status.rawValue ?? "unknown",
            lsOnline: snap?.lsOnline ?? false,
            apiRevision: snap?.apiRevision ?? host.apiRevision,
            consecutiveFailures: consecutiveFailureCount(for: host.id),
            inCooldown: isHostInCooldown(host.id),
            inUnreachableBackoff: isHostInUnreachableBackoff(host.id),
            lastLatencyMs: snap?.latencyMs,
            lastErrorCode: lastPollErrorByHostId[host.id]?.diagnosticCode,
            projectCount: snap?.projectCount ?? 0,
            activeThreadCount: snap?.activeThreadCount ?? 0
        )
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
        unreachableBackoffUntilByHostId.removeValue(forKey: resolvedId)
        hostGenerationById[resolvedId, default: 0] += 1
        activeHostId = resolvedId
        cacheStore.saveHosts(hosts)
        diagnosticsStore.record(
            level: .info,
            category: .auth,
            event: "host_paired",
            routeTemplate: "/_r/api/v1/auth/redeem",
            method: "POST",
            hostOrigin: canonicalOrigin,
            meta: [
                "role": .string(profile.role.rawValue),
                "apiRevision": .int(profile.apiRevision),
                "replaced": .bool(replacingHostId != nil),
            ]
        )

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
        let removedOrigin = hosts.first(where: { $0.id == hostId })?.origin
        try? tokenVault.deleteToken(for: hostId)
        hosts.removeAll { $0.id == hostId }
        snapshotsByHostId.removeValue(forKey: hostId)
        decisionsByHostId.removeValue(forKey: hostId)
        tasksByHostId.removeValue(forKey: hostId)
        cooldownUntilByHostId.removeValue(forKey: hostId)
        lastPollErrorByHostId.removeValue(forKey: hostId)
        consecutiveFailureCountByHostId.removeValue(forKey: hostId)
        unreachableBackoffUntilByHostId.removeValue(forKey: hostId)
        hostGenerationById[hostId, default: 0] += 1
        unauthorizedHostIds.remove(hostId)
        if activeHostId == hostId {
            activeHostId = hosts.first?.id
            activeScopeKey = nil
            activeCoordinatorId = nil
            ensureActiveScopeSelection()
        }
        cacheStore.saveHosts(hosts)
        cacheStore.saveMetadataSnapshots(snapshotsByHostId)
        diagnosticsStore.record(
            level: .info,
            category: .auth,
            event: "host_removed_locally",
            hostOrigin: removedOrigin
        )
    }

    public func markHostUnauthorized(_ hostId: UUID, message: String? = nil) {
        unauthorizedHostIds.insert(hostId)
        consecutiveFailureCountByHostId[hostId] = 0
        unreachableBackoffUntilByHostId.removeValue(forKey: hostId)
        let resolvedMessage = message ?? "授权已失效或过期，请重新扫码配对"
        let hostOrigin = hosts.first { $0.id == hostId }?.origin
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
                errorMessage: resolvedMessage,
                projectCount: prev.projectCount,
                activeThreadCount: prev.activeThreadCount,
                runningThreadCount: prev.runningThreadCount,
                pendingDecisionCount: prev.pendingDecisionCount,
                openTodoCount: prev.openTodoCount,
                projects: prev.projects
            )
        } else {
            let host = hosts.first { $0.id == hostId }
            snapshotsByHostId[hostId] = HostRuntimeSnapshot(
                hostId: hostId,
                hostName: host?.name ?? "APT Host",
                status: .unauthorized,
                lsOnline: false,
                apiRevision: host?.apiRevision ?? 44,
                role: host?.role ?? .control,
                latencyMs: nil,
                lastSyncedAt: nil,
                cooldownUntil: nil,
                errorMessage: resolvedMessage
            )
        }
        cacheStore.saveMetadataSnapshots(snapshotsByHostId)
        diagnosticsStore.record(
            level: .warn,
            category: .auth,
            event: "host_marked_unauthorized",
            errorCode: "unauthorized",
            hostOrigin: hostOrigin
        )
    }

    // MARK: - Concurrent Multi-Host Aggregation (withTaskGroup + Single-Flight + 10.0s Timeout + 2-Failure Debounce + SWR)

    public func refreshAllHosts(reason: RefreshReason) async {
        if let existing = inFlightRefreshTask {
            let existingReason = inFlightRefreshReason
            await existing.value
            if reason != .manual || existingReason == .manual {
                return
            }
            if let activeAgain = inFlightRefreshTask {
                await activeAgain.value
                return
            }
        }

        let task = Task { [weak self] in
            guard let self else { return }
            await self.performRefreshAllHosts(reason: reason)
        }
        inFlightRefreshTask = task
        inFlightRefreshReason = reason
        await task.value
        if inFlightRefreshTask == task {
            inFlightRefreshTask = nil
            inFlightRefreshReason = nil
        }
    }

    private func performRefreshAllHosts(reason: RefreshReason) async {
        let now = Date()
        let respectUnreachableBackoff = (reason == .timer)
        let targets = hosts.filter { host in
            !isHostInCooldown(host.id, now: now)
                && !unauthorizedHostIds.contains(host.id)
                && (!respectUnreachableBackoff || !isHostInUnreachableBackoff(host.id, now: now))
        }
        guard !targets.isEmpty else { return }

        isRefreshing = true
        defer { isRefreshing = false }

        let clientRef = client
        let timeout = perHostTimeout
        let generationsSnapshot = Dictionary(uniqueKeysWithValues: targets.map { ($0.id, hostGenerationById[$0.id] ?? 0) })
        var didApplyOutcome = false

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
                if Task.isCancelled { break }
                let expectedGen = generationsSnapshot[hostId] ?? 0
                if applyOutcome(outcome, for: hostId, expectedGeneration: expectedGen) {
                    didApplyOutcome = true
                }
            }
        }
        if Task.isCancelled || !didApplyOutcome { return }
        ensureActiveScopeSelection()
        cacheStore.saveMetadataSnapshots(snapshotsByHostId)
    }

    public func refreshSingleHost(_ host: HostProfile) async {
        let expectedGen = hostGenerationById[host.id] ?? 0
        let outcome = await Self.fetchSingleHostWithTimeout(host: host, client: client, timeout: perHostTimeout)
        if Task.isCancelled { return }
        if applyOutcome(outcome, for: host.id, expectedGeneration: expectedGen) {
            ensureActiveScopeSelection()
            cacheStore.saveMetadataSnapshots(snapshotsByHostId)
        }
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
        if Task.isCancelled { return .cancelled }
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
                    if Task.isCancelled { return .cancelled }
                    let elapsed = started.duration(to: .now)
                    let latencyMs = Int(elapsed.components.seconds * 1000)
                        + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
                    return .success(summary: sum, decisions: decs, tasks: tks, latencyMs: max(1, latencyMs))
                } catch is CancellationError {
                    return .cancelled
                } catch let urlError as URLError where urlError.code == .cancelled {
                    return .cancelled
                } catch let err as APTRemoteError {
                    return Task.isCancelled ? .cancelled : .failure(err)
                } catch {
                    return Task.isCancelled ? .cancelled : .failure(.transport(error.localizedDescription))
                }
            }
            race.addTask {
                do {
                    try await Task.sleep(for: timeout)
                    return Task.isCancelled ? .cancelled : .failure(.timeout(seconds: timeoutSec))
                } catch {
                    return .cancelled
                }
            }
            let first = await race.next() ?? .cancelled
            race.cancelAll()
            if Task.isCancelled { return .cancelled }
            return first
        }
    }

    @discardableResult
    private func applyOutcome(
        _ outcome: HostPollOutcome,
        for hostId: UUID,
        expectedGeneration: Int
    ) -> Bool {
        guard (hostGenerationById[hostId] ?? 0) == expectedGeneration else { return false }
        guard let host = hosts.first(where: { $0.id == hostId }) else { return false }
        let prev = snapshotsByHostId[hostId]

        switch outcome {
        case .cancelled:
            return false

        case .success(let sum, let decs, let tks, let latencyMs):
            consecutiveFailureCountByHostId[hostId] = 0
            unreachableBackoffUntilByHostId.removeValue(forKey: hostId)
            lastPollErrorByHostId.removeValue(forKey: hostId)
            cooldownUntilByHostId.removeValue(forKey: hostId)
            unauthorizedHostIds.remove(hostId)
            if decisionsByHostId[hostId] != decs.decisions {
                decisionsByHostId[hostId] = decs.decisions
            }
            if tasksByHostId[hostId] != tks.tasks {
                tasksByHostId[hostId] = tks.tasks
            }

            let status: HostConnectionStatus = sum.lsOnline ? .online : .lsOffline
            if prev?.status != status {
                diagnosticsStore.record(
                    level: .info,
                    category: .polling,
                    event: "host_status_changed",
                    durationMs: latencyMs,
                    hostOrigin: host.origin,
                    meta: [
                        "from": .string(prev?.status.rawValue ?? "none"),
                        "to": .string(status.rawValue),
                        "lsOnline": .bool(sum.lsOnline),
                    ]
                )
            }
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
            return true

        case .failure(let error):
            lastPollErrorByHostId[hostId] = error
            switch error {
            case .unauthorized(_, let msg):
                markHostUnauthorized(hostId, message: msg)
                return true
            case .rateLimited(let retryAfterSec, let msg):
                let cooldownSeconds = TimeInterval(max(retryAfterSec, 10))
                let until = Date().addingTimeInterval(cooldownSeconds)
                cooldownUntilByHostId[hostId] = until
                diagnosticsStore.record(
                    level: .warn,
                    category: .polling,
                    event: "host_poll_rate_limited",
                    httpStatus: 429,
                    errorCode: "rate_limited",
                    hostOrigin: host.origin,
                    meta: ["retryAfterSec": .int(retryAfterSec)]
                )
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
                return true
            default:
                let failureCount = (consecutiveFailureCountByHostId[hostId] ?? 0) + 1
                consecutiveFailureCountByHostId[hostId] = failureCount
                if failureCount < Self.unreachableFailureThreshold {
                    diagnosticsStore.record(
                        level: .warn,
                        category: .polling,
                        event: "host_poll_transient_failure",
                        errorCode: error.diagnosticCode,
                        hostOrigin: host.origin,
                        meta: ["failureCount": .int(failureCount)]
                    )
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
                    return true
                }
                // 连续 >= 2 次失败：设置按主机指数退避（15s -> 30s -> 60s）并标记 .unreachable 保留 SWR 元数据
                let exponent = max(0, failureCount - Self.unreachableFailureThreshold)
                let backoffSeconds = min(60.0, 15.0 * pow(2.0, Double(exponent)))
                unreachableBackoffUntilByHostId[hostId] = Date().addingTimeInterval(backoffSeconds)
                if failureCount == Self.unreachableFailureThreshold {
                    diagnosticsStore.record(
                        level: .error,
                        category: .polling,
                        event: "host_unreachable",
                        errorCode: error.diagnosticCode,
                        hostOrigin: host.origin,
                        meta: [
                            "failureCount": .int(failureCount),
                            "backoffSec": .int(Int(backoffSeconds)),
                        ]
                    )
                }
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
                return true
            }
        }
    }

    // MARK: - Foreground Adaptive Polling

    public nonisolated static func adaptivePollingIntervalSeconds(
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
            return min(base, 10)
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
                let hasRunningThreads = self.hasAnyReachableRunningThreads
                let hasTransientFailure = self.hosts.contains { host in
                    !self.unauthorizedHostIds.contains(host.id)
                        && !self.isHostInCooldown(host.id)
                        && (self.consecutiveFailureCountByHostId[host.id] ?? 0) > 0
                        && (self.consecutiveFailureCountByHostId[host.id] ?? 0) < Self.unreachableFailureThreshold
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
        inFlightRefreshTask?.cancel()
        inFlightRefreshTask = nil
        inFlightRefreshReason = nil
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

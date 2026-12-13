import Foundation

public enum HostConnectionStatus: String, Codable, Sendable, Equatable {
    case online
    case lsOffline
    case syncing
    case unreachable
    case unauthorized
    case rateLimited

    public var displayLabel: String {
        switch self {
        case .online: return "在线"
        case .lsOffline: return "LS 离线"
        case .syncing: return "同步中"
        case .unreachable: return "不可达"
        case .unauthorized: return "授权失效"
        case .rateLimited: return "限流冷却"
        }
    }
}

public struct HostProfile: Codable, Sendable, Identifiable, Equatable {
    public let id: UUID
    public var name: String
    public var origin: String
    public var role: RemoteRole
    public var deviceId: String
    public var apiRevision: Int
    public var pairedAt: Date

    public init(
        id: UUID = UUID(),
        name: String,
        origin: String,
        role: RemoteRole,
        deviceId: String,
        apiRevision: Int = 42,
        pairedAt: Date = Date()
    ) {
        self.id = id
        self.name = name
        self.origin = origin
        self.role = role
        self.deviceId = deviceId
        self.apiRevision = apiRevision
        self.pairedAt = pairedAt
    }
}

public struct CoordinatorLiveDTO: Codable, Sendable, Equatable {
    public let conversationId: String?
    public let runState: String
    public let isRunning: Bool
    public let waitingForUserLocked: Bool
    public let currentStepTitle: String?
    public let activeToolLabel: String?
    public let stepsDone: Int?
    public let stepsTotal: Int?
    public let stepsPercent: Int?
    public let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case conversationId, runState, isRunning, waitingForUserLocked
        case currentStepTitle, activeToolLabel, stepsDone, stepsTotal, stepsPercent, updatedAt
    }

    public init(
        conversationId: String? = nil,
        runState: String = "",
        isRunning: Bool = false,
        waitingForUserLocked: Bool = false,
        currentStepTitle: String? = nil,
        activeToolLabel: String? = nil,
        stepsDone: Int? = nil,
        stepsTotal: Int? = nil,
        stepsPercent: Int? = nil,
        updatedAt: String? = nil
    ) {
        self.conversationId = conversationId
        self.runState = runState
        self.isRunning = isRunning
        self.waitingForUserLocked = waitingForUserLocked
        self.currentStepTitle = currentStepTitle
        self.activeToolLabel = activeToolLabel
        self.stepsDone = stepsDone
        self.stepsTotal = stepsTotal
        self.stepsPercent = stepsPercent
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId)
        let rs = try c.decodeIfPresent(String.self, forKey: .runState) ?? ""
        self.runState = rs
        self.isRunning = try c.decodeIfPresent(Bool.self, forKey: .isRunning) ?? false
        self.waitingForUserLocked = try c.decodeIfPresent(Bool.self, forKey: .waitingForUserLocked)
            ?? (rs == "RUN_STATE_WAITING_FOR_USER")
        self.currentStepTitle = try c.decodeIfPresent(String.self, forKey: .currentStepTitle)
        self.activeToolLabel = try c.decodeIfPresent(String.self, forKey: .activeToolLabel)
        self.stepsDone = try c.decodeIfPresent(Int.self, forKey: .stepsDone)
        self.stepsTotal = try c.decodeIfPresent(Int.self, forKey: .stepsTotal)
        self.stepsPercent = try c.decodeIfPresent(Int.self, forKey: .stepsPercent)
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct ProjectSummaryDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String { scopeKey }
    public let scopeKey: String
    public let coordinatorId: String
    public let projectId: String
    public let projectName: String
    public let workspacePath: String
    public let defaultBranch: String
    public let updatedAt: String
    public let activeThreadCount: Int
    public let runningThreadCount: Int
    public let waitingThreadCount: Int
    public let pendingDecisionCount: Int
    public let activeTaskCount: Int
    public let openTodoCount: Int
    public let coordinatorLive: CoordinatorLiveDTO?

    enum CodingKeys: String, CodingKey {
        case scopeKey, coordinatorId, projectId, projectName, workspacePath, defaultBranch
        case updatedAt, activeThreadCount, runningThreadCount, waitingThreadCount
        case pendingDecisionCount, activeTaskCount, openTodoCount, coordinatorLive
    }

    public init(
        scopeKey: String,
        coordinatorId: String,
        projectId: String = "",
        projectName: String,
        workspacePath: String = "",
        defaultBranch: String = "main",
        updatedAt: String = "",
        activeThreadCount: Int = 0,
        runningThreadCount: Int = 0,
        waitingThreadCount: Int = 0,
        pendingDecisionCount: Int = 0,
        activeTaskCount: Int = 0,
        openTodoCount: Int = 0,
        coordinatorLive: CoordinatorLiveDTO? = nil
    ) {
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectId = projectId
        self.projectName = projectName
        self.workspacePath = workspacePath
        self.defaultBranch = defaultBranch
        self.updatedAt = updatedAt
        self.activeThreadCount = activeThreadCount
        self.runningThreadCount = runningThreadCount
        self.waitingThreadCount = waitingThreadCount
        self.pendingDecisionCount = pendingDecisionCount
        self.activeTaskCount = activeTaskCount
        self.openTodoCount = openTodoCount
        self.coordinatorLive = coordinatorLive
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let ws = try c.decodeIfPresent(String.self, forKey: .workspacePath) ?? ""
        self.scopeKey = try c.decodeIfPresent(String.self, forKey: .scopeKey) ?? ws
        self.coordinatorId = try c.decodeIfPresent(String.self, forKey: .coordinatorId) ?? ""
        self.projectId = try c.decodeIfPresent(String.self, forKey: .projectId) ?? ""
        self.projectName = try c.decodeIfPresent(String.self, forKey: .projectName) ?? "Project"
        self.workspacePath = ws
        self.defaultBranch = try c.decodeIfPresent(String.self, forKey: .defaultBranch) ?? ""
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        self.activeThreadCount = try c.decodeIfPresent(Int.self, forKey: .activeThreadCount) ?? 0
        self.runningThreadCount = try c.decodeIfPresent(Int.self, forKey: .runningThreadCount) ?? 0
        self.waitingThreadCount = try c.decodeIfPresent(Int.self, forKey: .waitingThreadCount) ?? 0
        self.pendingDecisionCount = try c.decodeIfPresent(Int.self, forKey: .pendingDecisionCount) ?? 0
        self.activeTaskCount = try c.decodeIfPresent(Int.self, forKey: .activeTaskCount) ?? 0
        self.openTodoCount = try c.decodeIfPresent(Int.self, forKey: .openTodoCount) ?? 0
        self.coordinatorLive = try c.decodeIfPresent(CoordinatorLiveDTO.self, forKey: .coordinatorLive)
    }
}

public struct HostSummaryResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let hostName: String
    public let lsOnline: Bool
    public let apiRevision: Int
    public let projectCount: Int
    public let activeThreadCount: Int
    public let runningThreadCount: Int
    public let pendingDecisionCount: Int
    public let openTodoCount: Int
    public let projects: [ProjectSummaryDTO]

    enum CodingKeys: String, CodingKey {
        case ok, hostName, lsOnline, apiRevision, projectCount
        case activeThreadCount, runningThreadCount, pendingDecisionCount, openTodoCount, projects
    }

    public init(
        ok: Bool = true,
        hostName: String,
        lsOnline: Bool,
        apiRevision: Int = 42,
        projectCount: Int = 0,
        activeThreadCount: Int = 0,
        runningThreadCount: Int = 0,
        pendingDecisionCount: Int = 0,
        openTodoCount: Int = 0,
        projects: [ProjectSummaryDTO] = []
    ) {
        self.ok = ok
        self.hostName = hostName
        self.lsOnline = lsOnline
        self.apiRevision = apiRevision
        self.projectCount = projectCount
        self.activeThreadCount = activeThreadCount
        self.runningThreadCount = runningThreadCount
        self.pendingDecisionCount = pendingDecisionCount
        self.openTodoCount = openTodoCount
        self.projects = projects
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.hostName = try c.decodeIfPresent(String.self, forKey: .hostName) ?? "APT Host"
        self.lsOnline = try c.decodeIfPresent(Bool.self, forKey: .lsOnline) ?? false
        self.apiRevision = try c.decodeIfPresent(Int.self, forKey: .apiRevision) ?? 41
        let decodedProjects = try c.decodeIfPresent([ProjectSummaryDTO].self, forKey: .projects) ?? []
        self.projects = decodedProjects
        self.projectCount = try c.decodeIfPresent(Int.self, forKey: .projectCount) ?? decodedProjects.count
        self.activeThreadCount = try c.decodeIfPresent(Int.self, forKey: .activeThreadCount) ?? 0
        self.runningThreadCount = try c.decodeIfPresent(Int.self, forKey: .runningThreadCount) ?? 0
        self.pendingDecisionCount = try c.decodeIfPresent(Int.self, forKey: .pendingDecisionCount) ?? 0
        self.openTodoCount = try c.decodeIfPresent(Int.self, forKey: .openTodoCount) ?? 0
    }
}

public struct ProjectsResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let hostName: String
    public let lsOnline: Bool
    public let apiRevision: Int
    public let probedCoordinatorIds: [String]
    public let projects: [ProjectSummaryDTO]

    enum CodingKeys: String, CodingKey {
        case ok, hostName, lsOnline, apiRevision, probedCoordinatorIds, projects
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.hostName = try c.decodeIfPresent(String.self, forKey: .hostName) ?? "APT Host"
        self.lsOnline = try c.decodeIfPresent(Bool.self, forKey: .lsOnline) ?? false
        self.apiRevision = try c.decodeIfPresent(Int.self, forKey: .apiRevision) ?? 41
        self.probedCoordinatorIds = try c.decodeIfPresent([String].self, forKey: .probedCoordinatorIds) ?? []
        self.projects = try c.decodeIfPresent([ProjectSummaryDTO].self, forKey: .projects) ?? []
    }
}

/// 仅包含非敏感运行时元数据（绝不落盘任何 aptr_ 令牌或对话正文）
public struct HostRuntimeSnapshot: Codable, Sendable, Equatable {
    public let hostId: UUID
    public let hostName: String
    public let status: HostConnectionStatus
    public let lsOnline: Bool
    public let apiRevision: Int
    public let role: RemoteRole
    public let latencyMs: Int?
    public let lastSyncedAt: Date?
    public let cooldownUntil: Date?
    public let errorMessage: String?
    public let projectCount: Int
    public let activeThreadCount: Int
    public let runningThreadCount: Int
    public let pendingDecisionCount: Int
    public let openTodoCount: Int
    public let projects: [ProjectSummaryDTO]

    public init(
        hostId: UUID,
        hostName: String,
        status: HostConnectionStatus,
        lsOnline: Bool,
        apiRevision: Int,
        role: RemoteRole,
        latencyMs: Int? = nil,
        lastSyncedAt: Date? = nil,
        cooldownUntil: Date? = nil,
        errorMessage: String? = nil,
        projectCount: Int = 0,
        activeThreadCount: Int = 0,
        runningThreadCount: Int = 0,
        pendingDecisionCount: Int = 0,
        openTodoCount: Int = 0,
        projects: [ProjectSummaryDTO] = []
    ) {
        self.hostId = hostId
        self.hostName = hostName
        self.status = status
        self.lsOnline = lsOnline
        self.apiRevision = apiRevision
        self.role = role
        self.latencyMs = latencyMs
        self.lastSyncedAt = lastSyncedAt
        self.cooldownUntil = cooldownUntil
        self.errorMessage = errorMessage
        self.projectCount = projectCount
        self.activeThreadCount = activeThreadCount
        self.runningThreadCount = runningThreadCount
        self.pendingDecisionCount = pendingDecisionCount
        self.openTodoCount = openTodoCount
        self.projects = projects
    }
}

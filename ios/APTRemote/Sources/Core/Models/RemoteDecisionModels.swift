import Foundation

public struct DecisionOptionDTO: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let label: String
    public let action: String?
    public let message: String?
    public let style: String?
    public let requiresLsOnline: Bool
    public let executable: Bool

    enum CodingKeys: String, CodingKey {
        case id, label, action, message, style, requiresLsOnline, executable
    }

    public init(
        id: String,
        label: String,
        action: String? = nil,
        message: String? = nil,
        style: String? = nil,
        requiresLsOnline: Bool = true,
        executable: Bool = true
    ) {
        self.id = id
        self.label = label
        self.action = action
        self.message = message
        self.style = style
        self.requiresLsOnline = requiresLsOnline
        self.executable = executable
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedId = try c.decode(String.self, forKey: .id)
        self.id = decodedId
        self.label = try c.decodeIfPresent(String.self, forKey: .label) ?? decodedId
        let act = try c.decodeIfPresent(String.self, forKey: .action)
        self.action = act
        self.message = try c.decodeIfPresent(String.self, forKey: .message)
        self.style = try c.decodeIfPresent(String.self, forKey: .style)
        let defaultRequiresLs = (act != "dismiss" && act != "archive_thread")
        self.requiresLsOnline = try c.decodeIfPresent(Bool.self, forKey: .requiresLsOnline) ?? defaultRequiresLs
        self.executable = try c.decodeIfPresent(Bool.self, forKey: .executable) ?? true
    }
}

public struct RemoteDecisionDTO: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let source: String?
    public let autoKind: String?
    public let lastCommit: String?
    public let threadId: String?
    public let threadLocalId: String?
    public let threadTitle: String?
    public let branch: String?
    public let aheadCount: Int?
    public let title: String
    public let summary: String
    public let status: String?
    public let createdAt: String?
    public let scopeKey: String
    public let coordinatorId: String
    public let projectId: String
    public let projectName: String
    public let lsOnline: Bool
    public let canMutate: Bool
    public let canDismiss: Bool
    public let canSendToCoordinator: Bool
    public let options: [DecisionOptionDTO]

    enum CodingKeys: String, CodingKey {
        case id, source, autoKind, lastCommit, threadId, threadLocalId, threadTitle
        case branch, aheadCount, title, summary, status, createdAt
        case scopeKey, workspaceKey, coordinatorId, projectId, projectName
        case lsOnline, canMutate, canDismiss, canSendToCoordinator, options
    }

    public init(
        id: String,
        source: String? = "explicit",
        autoKind: String? = nil,
        lastCommit: String? = nil,
        threadId: String? = nil,
        threadLocalId: String? = nil,
        threadTitle: String? = nil,
        branch: String? = nil,
        aheadCount: Int? = nil,
        title: String,
        summary: String,
        status: String? = "pending",
        createdAt: String? = nil,
        scopeKey: String,
        coordinatorId: String,
        projectId: String = "",
        projectName: String,
        lsOnline: Bool = true,
        canMutate: Bool = true,
        canDismiss: Bool = true,
        canSendToCoordinator: Bool = true,
        options: [DecisionOptionDTO] = []
    ) {
        self.id = id
        self.source = source
        self.autoKind = autoKind
        self.lastCommit = lastCommit
        self.threadId = threadId
        self.threadLocalId = threadLocalId
        self.threadTitle = threadTitle
        self.branch = branch
        self.aheadCount = aheadCount
        self.title = title
        self.summary = summary
        self.status = status
        self.createdAt = createdAt
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectId = projectId
        self.projectName = projectName
        self.lsOnline = lsOnline
        self.canMutate = canMutate
        self.canDismiss = canDismiss
        self.canSendToCoordinator = canSendToCoordinator
        self.options = options
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedId = try c.decode(String.self, forKey: .id)
        self.id = decodedId
        self.source = try c.decodeIfPresent(String.self, forKey: .source)
        self.autoKind = try c.decodeIfPresent(String.self, forKey: .autoKind)
        self.lastCommit = try c.decodeIfPresent(String.self, forKey: .lastCommit)
        self.threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        self.threadLocalId = try c.decodeIfPresent(String.self, forKey: .threadLocalId)
        self.threadTitle = try c.decodeIfPresent(String.self, forKey: .threadTitle)
        self.branch = try c.decodeIfPresent(String.self, forKey: .branch)
        self.aheadCount = try c.decodeIfPresent(Int.self, forKey: .aheadCount)
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? decodedId
        self.summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        self.status = try c.decodeIfPresent(String.self, forKey: .status)
        self.createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
        let sk = try c.decodeIfPresent(String.self, forKey: .scopeKey)
        let wk = try c.decodeIfPresent(String.self, forKey: .workspaceKey)
        self.scopeKey = sk ?? wk ?? ""
        self.coordinatorId = try c.decodeIfPresent(String.self, forKey: .coordinatorId) ?? ""
        self.projectId = try c.decodeIfPresent(String.self, forKey: .projectId) ?? ""
        self.projectName = try c.decodeIfPresent(String.self, forKey: .projectName) ?? "Project"
        self.lsOnline = try c.decodeIfPresent(Bool.self, forKey: .lsOnline) ?? false
        self.canMutate = try c.decodeIfPresent(Bool.self, forKey: .canMutate) ?? false
        self.canDismiss = try c.decodeIfPresent(Bool.self, forKey: .canDismiss) ?? false
        self.canSendToCoordinator = try c.decodeIfPresent(Bool.self, forKey: .canSendToCoordinator) ?? false
        self.options = try c.decodeIfPresent([DecisionOptionDTO].self, forKey: .options) ?? []
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encodeIfPresent(source, forKey: .source)
        try c.encodeIfPresent(autoKind, forKey: .autoKind)
        try c.encodeIfPresent(lastCommit, forKey: .lastCommit)
        try c.encodeIfPresent(threadId, forKey: .threadId)
        try c.encodeIfPresent(threadLocalId, forKey: .threadLocalId)
        try c.encodeIfPresent(threadTitle, forKey: .threadTitle)
        try c.encodeIfPresent(branch, forKey: .branch)
        try c.encodeIfPresent(aheadCount, forKey: .aheadCount)
        try c.encode(title, forKey: .title)
        try c.encode(summary, forKey: .summary)
        try c.encodeIfPresent(status, forKey: .status)
        try c.encodeIfPresent(createdAt, forKey: .createdAt)
        try c.encode(scopeKey, forKey: .scopeKey)
        try c.encode(coordinatorId, forKey: .coordinatorId)
        try c.encode(projectId, forKey: .projectId)
        try c.encode(projectName, forKey: .projectName)
        try c.encode(lsOnline, forKey: .lsOnline)
        try c.encode(canMutate, forKey: .canMutate)
        try c.encode(canDismiss, forKey: .canDismiss)
        try c.encode(canSendToCoordinator, forKey: .canSendToCoordinator)
        try c.encode(options, forKey: .options)
    }
}

public struct DecisionsResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let hostName: String
    public let lsOnline: Bool
    public let total: Int
    public let decisions: [RemoteDecisionDTO]

    enum CodingKeys: String, CodingKey {
        case ok, hostName, lsOnline, total, decisions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.hostName = try c.decodeIfPresent(String.self, forKey: .hostName) ?? "APT Host"
        self.lsOnline = try c.decodeIfPresent(Bool.self, forKey: .lsOnline) ?? false
        let items = try c.decodeIfPresent([RemoteDecisionDTO].self, forKey: .decisions) ?? []
        self.decisions = items
        self.total = try c.decodeIfPresent(Int.self, forKey: .total) ?? items.count
    }
}

public struct DecisionResolveRequest: Encodable, Sendable, Equatable {
    public let decisionId: String?
    public let optionId: String?
    public let action: String?
    public let message: String?
    public let customMessage: String?
    public let label: String?
    public let title: String?
    public let summary: String?
    public let threadId: String?
    public let autoKind: String?
    public let lastCommit: String?
    public let workspaceKey: String
    public let coordinatorId: String

    public init(
        decisionId: String? = nil,
        optionId: String? = nil,
        action: String? = nil,
        message: String? = nil,
        customMessage: String? = nil,
        label: String? = nil,
        title: String? = nil,
        summary: String? = nil,
        threadId: String? = nil,
        autoKind: String? = nil,
        lastCommit: String? = nil,
        workspaceKey: String,
        coordinatorId: String
    ) {
        self.decisionId = decisionId
        self.optionId = optionId
        self.action = action
        self.message = message
        self.customMessage = customMessage
        self.label = label
        self.title = title
        self.summary = summary
        self.threadId = threadId
        self.autoKind = autoKind
        self.lastCommit = lastCommit
        self.workspaceKey = workspaceKey
        self.coordinatorId = coordinatorId
    }
}

public struct DecisionResolveResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let scopeKey: String?
    public let coordinatorId: String?
    public let action: String?
    public let decisionId: String?
    public let threadId: String?
}

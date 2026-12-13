import Foundation

public enum CoordinatorForceMode: String, Encodable, Sendable, Equatable {
    case none
    case cancelAndSend = "cancel_and_send"
    case sendAnyway = "send_anyway"
}

/// 铁律：严禁定义 customAgentSpec / model / reasoningEffort / effort / cascadeConfig 等越权字段
public struct CoordinatorSendRequest: Encodable, Sendable, Equatable {
    public let coordinatorId: String
    public let workspaceKey: String
    public let clientRequestId: String
    public let message: String
    public let forceMode: CoordinatorForceMode

    public init(
        coordinatorId: String,
        workspaceKey: String,
        clientRequestId: String,
        message: String,
        forceMode: CoordinatorForceMode = .none
    ) {
        self.coordinatorId = coordinatorId
        self.workspaceKey = workspaceKey
        self.clientRequestId = clientRequestId
        self.message = message
        self.forceMode = forceMode
    }
}

public struct CoordinatorSendResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let sent: Bool
    public let deduplicated: Bool
    public let idempotentReplay: Bool?
    public let verifiedViaTranscript: Bool?
    public let clientRequestId: String
    public let coordinatorId: String
    public let sentAt: String
}

public struct CoordinatorCancelRequest: Encodable, Sendable, Equatable {
    public let coordinatorId: String
    public let killBackgroundTasks: Bool
    public let forceTree: Bool

    public init(
        coordinatorId: String,
        killBackgroundTasks: Bool = true,
        forceTree: Bool = false
    ) {
        self.coordinatorId = coordinatorId
        self.killBackgroundTasks = killBackgroundTasks
        self.forceTree = forceTree
    }
}

public struct CoordinatorCancelResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let canceled: Bool
    public let alreadyIdle: Bool
    public let coordinatorId: String
}

public struct TranscriptTraceEntryDTO: Codable, Sendable, Equatable {
    public let kind: String
    public let text: String?
    public let durationSec: Int?
    public let toolName: String?
    public let label: String?
    public let target: String?
    public let running: Bool?
    public let done: Bool?

    enum CodingKeys: String, CodingKey {
        case kind, text, durationSec, toolName, name, label, target, running, done
    }

    public init(
        kind: String,
        text: String? = nil,
        durationSec: Int? = nil,
        toolName: String? = nil,
        label: String? = nil,
        target: String? = nil,
        running: Bool? = nil,
        done: Bool? = nil
    ) {
        self.kind = kind
        self.text = text
        self.durationSec = durationSec
        self.toolName = toolName
        self.label = label
        self.target = target
        self.running = running
        self.done = done
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "note"
        self.text = try c.decodeIfPresent(String.self, forKey: .text)
        self.durationSec = try c.decodeIfPresent(Int.self, forKey: .durationSec)
        let tn = try c.decodeIfPresent(String.self, forKey: .toolName)
        let nm = try c.decodeIfPresent(String.self, forKey: .name)
        self.toolName = tn ?? nm
        self.label = try c.decodeIfPresent(String.self, forKey: .label)
        self.target = try c.decodeIfPresent(String.self, forKey: .target)
        self.running = try c.decodeIfPresent(Bool.self, forKey: .running)
        self.done = try c.decodeIfPresent(Bool.self, forKey: .done)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(kind, forKey: .kind)
        try c.encodeIfPresent(text, forKey: .text)
        try c.encodeIfPresent(durationSec, forKey: .durationSec)
        try c.encodeIfPresent(toolName, forKey: .toolName)
        try c.encodeIfPresent(label, forKey: .label)
        try c.encodeIfPresent(target, forKey: .target)
        try c.encodeIfPresent(running, forKey: .running)
        try c.encodeIfPresent(done, forKey: .done)
    }
}

public struct TranscriptStepItemDTO: Codable, Sendable, Equatable {
    public let title: String
    public let status: String

    public init(title: String, status: String) {
        self.title = title
        self.status = status
    }
}

public struct TranscriptItemDTO: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let kind: String
    public let text: String?
    public let title: String?
    public let summary: String?
    public let output: String?
    public let activeHeader: String?
    public let lastFocus: String?
    public let taskId: String?
    public let exitCode: Int?
    public let createdAt: String?
    public let threadLocalId: String?
    public let isMilestone: Bool?
    public let isFinalReply: Bool?
    public let model: String?
    public let durationSec: Int?
    public let thinking: String?
    public let entries: [TranscriptTraceEntryDTO]?
    public let steps: [TranscriptStepItemDTO]?
    public let taskText: String?
    public let contextText: String?

    enum CodingKeys: String, CodingKey {
        case id, kind, text, title, summary, output, activeHeader, lastFocus
        case taskId, exitCode, createdAt, threadLocalId, isMilestone, isFinalReply
        case model, durationSec, thinking, entries, steps, taskText, contextText
    }

    public init(
        id: String,
        kind: String,
        text: String? = nil,
        title: String? = nil,
        summary: String? = nil,
        output: String? = nil,
        activeHeader: String? = nil,
        lastFocus: String? = nil,
        taskId: String? = nil,
        exitCode: Int? = nil,
        createdAt: String? = nil,
        threadLocalId: String? = nil,
        isMilestone: Bool? = nil,
        isFinalReply: Bool? = nil,
        model: String? = nil,
        durationSec: Int? = nil,
        thinking: String? = nil,
        entries: [TranscriptTraceEntryDTO]? = nil,
        steps: [TranscriptStepItemDTO]? = nil,
        taskText: String? = nil,
        contextText: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.title = title
        self.summary = summary
        self.output = output
        self.activeHeader = activeHeader
        self.lastFocus = lastFocus
        self.taskId = taskId
        self.exitCode = exitCode
        self.createdAt = createdAt
        self.threadLocalId = threadLocalId
        self.isMilestone = isMilestone
        self.isFinalReply = isFinalReply
        self.model = model
        self.durationSec = durationSec
        self.thinking = thinking
        self.entries = entries
        self.steps = steps
        self.taskText = taskText
        self.contextText = contextText
    }
}

public struct CoordinatorMessagesResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let scopeKey: String
    public let coordinatorId: String
    public let projectName: String
    public let lsOnline: Bool
    public let waitingForUserLocked: Bool
    public let liveState: CoordinatorLiveDTO
    public let activeActivity: String
    public let stepCount: Int
    public let totalItems: Int
    public let hasMore: Bool
    public let items: [TranscriptItemDTO]

    enum CodingKeys: String, CodingKey {
        case ok, scopeKey, coordinatorId, projectName, lsOnline, waitingForUserLocked
        case liveState, activeActivity, stepCount, totalItems, hasMore, items, messages
    }

    public init(
        ok: Bool = true,
        scopeKey: String,
        coordinatorId: String,
        projectName: String,
        lsOnline: Bool,
        waitingForUserLocked: Bool,
        liveState: CoordinatorLiveDTO,
        activeActivity: String = "",
        stepCount: Int = 0,
        totalItems: Int = 0,
        hasMore: Bool = false,
        items: [TranscriptItemDTO] = []
    ) {
        self.ok = ok
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectName = projectName
        self.lsOnline = lsOnline
        self.waitingForUserLocked = waitingForUserLocked
        self.liveState = liveState
        self.activeActivity = activeActivity
        self.stepCount = stepCount
        self.totalItems = totalItems
        self.hasMore = hasMore
        self.items = items
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.scopeKey = try c.decodeIfPresent(String.self, forKey: .scopeKey) ?? ""
        self.coordinatorId = try c.decodeIfPresent(String.self, forKey: .coordinatorId) ?? ""
        self.projectName = try c.decodeIfPresent(String.self, forKey: .projectName) ?? "Project"
        self.lsOnline = try c.decodeIfPresent(Bool.self, forKey: .lsOnline) ?? false
        let live = try c.decodeIfPresent(CoordinatorLiveDTO.self, forKey: .liveState) ?? CoordinatorLiveDTO()
        self.liveState = live
        self.waitingForUserLocked = try c.decodeIfPresent(Bool.self, forKey: .waitingForUserLocked)
            ?? live.waitingForUserLocked
        self.activeActivity = try c.decodeIfPresent(String.self, forKey: .activeActivity) ?? ""
        self.stepCount = try c.decodeIfPresent(Int.self, forKey: .stepCount) ?? 0
        let decodedItems = try c.decodeIfPresent([TranscriptItemDTO].self, forKey: .items)
        let fallbackMessages = try c.decodeIfPresent([TranscriptItemDTO].self, forKey: .messages)
        let finalItems = decodedItems ?? fallbackMessages ?? []
        self.items = finalItems
        self.totalItems = try c.decodeIfPresent(Int.self, forKey: .totalItems) ?? finalItems.count
        self.hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
    }
}

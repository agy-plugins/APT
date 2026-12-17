import Foundation

public enum CoordinatorForceMode: String, Encodable, Sendable, Equatable {
    case none
    case cancelAndSend = "cancel_and_send"
    case sendAnyway = "send_anyway"
}

public struct RemoteAttachmentUploadDTO: Codable, Sendable, Equatable {
    public let name: String
    public let mimeType: String
    public let dataUrl: String

    public init(name: String, mimeType: String, dataUrl: String) {
        self.name = name
        self.mimeType = mimeType
        self.dataUrl = dataUrl
    }
}

public struct RemoteMessageAttachmentDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String { "\(uri)::\(name)" }
    public let name: String
    public let mimeType: String
    public let uri: String
    public let category: String

    enum CodingKeys: String, CodingKey {
        case name, mimeType, uri, category
    }

    public init(name: String, mimeType: String, uri: String, category: String = "") {
        self.name = name
        self.mimeType = mimeType
        self.uri = uri
        self.category = category
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = try c.decodeIfPresent(String.self, forKey: .name) ?? "attachment"
        self.mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType) ?? "application/octet-stream"
        self.uri = try c.decodeIfPresent(String.self, forKey: .uri) ?? ""
        self.category = try c.decodeIfPresent(String.self, forKey: .category) ?? ""
    }
}

public struct RemoteSideThreadDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String { threadId.isEmpty ? (conversationId.isEmpty ? localId : conversationId) : threadId }
    public let threadId: String
    public let localId: String
    public let conversationId: String
    public let title: String
    public let status: String
    public let engine: String

    enum CodingKeys: String, CodingKey {
        case threadId, localId, displayId, conversationId, title, status, engine
    }

    public init(
        threadId: String,
        localId: String,
        conversationId: String = "",
        title: String = "",
        status: String = "idle",
        engine: String = "antigravity"
    ) {
        self.threadId = threadId
        self.localId = localId
        self.conversationId = conversationId
        self.title = title
        self.status = status
        self.engine = engine
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tid = try c.decodeIfPresent(String.self, forKey: .threadId) ?? ""
        let loc = try c.decodeIfPresent(String.self, forKey: .localId)
        let disp = try c.decodeIfPresent(String.self, forKey: .displayId)
        let resolvedLocal = (loc?.isEmpty == false ? loc : disp) ?? tid
        self.threadId = tid.isEmpty ? resolvedLocal : tid
        self.localId = resolvedLocal
        self.conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId) ?? ""
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? resolvedLocal
        self.status = try c.decodeIfPresent(String.self, forKey: .status) ?? "idle"
        self.engine = try c.decodeIfPresent(String.self, forKey: .engine) ?? "antigravity"
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(threadId, forKey: .threadId)
        try c.encode(localId, forKey: .localId)
        try c.encode(conversationId, forKey: .conversationId)
        try c.encode(title, forKey: .title)
        try c.encode(status, forKey: .status)
        try c.encode(engine, forKey: .engine)
    }
}

/// 铁律：严禁定义 customAgentSpec / model / reasoningEffort / effort / cascadeConfig 等越权字段
public struct CoordinatorSendRequest: Encodable, Sendable, Equatable {
    public let coordinatorId: String
    public let workspaceKey: String
    public let clientRequestId: String
    public let message: String
    public let forceMode: CoordinatorForceMode
    public let attachments: [RemoteAttachmentUploadDTO]?

    public init(
        coordinatorId: String,
        workspaceKey: String,
        clientRequestId: String,
        message: String,
        forceMode: CoordinatorForceMode = .none,
        attachments: [RemoteAttachmentUploadDTO]? = nil
    ) {
        self.coordinatorId = coordinatorId
        self.workspaceKey = workspaceKey
        self.clientRequestId = clientRequestId
        self.message = message
        self.forceMode = forceMode
        self.attachments = (attachments?.isEmpty == false) ? attachments : nil
    }
}

/// 铁律：严禁定义 customAgentSpec / model / reasoningEffort / effort / cascadeConfig 等越权字段
public struct ThreadSendRequest: Encodable, Sendable, Equatable {
    public let scopeKey: String
    public let threadId: String
    public let conversationId: String?
    public let text: String
    public let attachments: [RemoteAttachmentUploadDTO]?
    public let clientRequestId: String
    public let forceMode: CoordinatorForceMode?

    public init(
        scopeKey: String,
        threadId: String,
        conversationId: String? = nil,
        text: String,
        attachments: [RemoteAttachmentUploadDTO]? = nil,
        clientRequestId: String,
        forceMode: CoordinatorForceMode? = nil
    ) {
        self.scopeKey = scopeKey
        self.threadId = threadId
        self.conversationId = (conversationId?.isEmpty == false) ? conversationId : nil
        self.text = text
        self.attachments = (attachments?.isEmpty == false) ? attachments : nil
        self.clientRequestId = clientRequestId
        self.forceMode = forceMode
    }
}

public struct ThreadSendResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let sent: Bool
    public let deduplicated: Bool
    public let idempotentReplay: Bool?
    public let verifiedViaTranscript: Bool?
    public let clientRequestId: String?
    public let threadId: String?
    public let conversationId: String?
    public let sentAt: String?

    enum CodingKeys: String, CodingKey {
        case ok, sent, deduplicated, idempotentReplay, verifiedViaTranscript
        case clientRequestId, threadId, conversationId, sentAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.sent = try c.decodeIfPresent(Bool.self, forKey: .sent) ?? true
        self.deduplicated = try c.decodeIfPresent(Bool.self, forKey: .deduplicated) ?? false
        self.idempotentReplay = try c.decodeIfPresent(Bool.self, forKey: .idempotentReplay)
        self.verifiedViaTranscript = try c.decodeIfPresent(Bool.self, forKey: .verifiedViaTranscript)
        self.clientRequestId = try c.decodeIfPresent(String.self, forKey: .clientRequestId)
        self.threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        self.conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId)
        self.sentAt = try c.decodeIfPresent(String.self, forKey: .sentAt)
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
    public let attachments: [RemoteMessageAttachmentDTO]?

    enum CodingKeys: String, CodingKey {
        case id, kind, text, title, summary, output, activeHeader, lastFocus
        case taskId, exitCode, createdAt, threadLocalId, isMilestone, isFinalReply
        case model, durationSec, thinking, entries, steps, taskText, contextText, attachments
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
        contextText: String? = nil,
        attachments: [RemoteMessageAttachmentDTO]? = nil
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
        self.attachments = attachments
    }
}

public struct OptimisticAttachmentPreview: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let category: HostFileCategory
    public let cacheKey: String
    public let previewImageData: Data?

    public init(
        id: String = UUID().uuidString,
        name: String,
        category: HostFileCategory? = nil,
        cacheKey: String? = nil,
        previewImageData: Data? = nil
    ) {
        self.id = id
        self.name = name
        self.category = category ?? HostFileCategory.infer(uri: name, mimeType: nil, name: name)
        if let cacheKey, !cacheKey.isEmpty {
            self.cacheKey = cacheKey
        } else {
            self.cacheKey = id
        }
        self.previewImageData = previewImageData
    }

    public static func == (lhs: OptimisticAttachmentPreview, rhs: OptimisticAttachmentPreview) -> Bool {
        lhs.id == rhs.id
            && lhs.cacheKey == rhs.cacheKey
            && lhs.category == rhs.category
            && lhs.name == rhs.name
            && lhs.previewImageData == rhs.previewImageData
    }
}

public enum OptimisticSendStatus: String, Sendable, Equatable {
    case sending
    case deliveredAwaitingFlush
}

public struct OptimisticOutgoingMessage: Identifiable, Equatable, Sendable {
    public let id: String
    public let text: String
    public let attachments: [OptimisticAttachmentPreview]
    public let createdAt: Date
    public var status: OptimisticSendStatus

    public var attachmentNames: [String] {
        attachments.map(\.name)
    }

    public init(
        id: String,
        text: String,
        attachments: [OptimisticAttachmentPreview],
        createdAt: Date = Date(),
        status: OptimisticSendStatus = .sending
    ) {
        self.id = id
        self.text = text
        self.attachments = attachments
        self.createdAt = createdAt
        self.status = status
    }

    public init(
        id: String,
        text: String,
        attachmentNames: [String] = [],
        createdAt: Date = Date(),
        status: OptimisticSendStatus = .sending
    ) {
        self.id = id
        self.text = text
        self.attachments = attachmentNames.enumerated().map { idx, name in
            OptimisticAttachmentPreview(id: "\(idx)::\(name)", name: name)
        }
        self.createdAt = createdAt
        self.status = status
    }

    public static func == (lhs: OptimisticOutgoingMessage, rhs: OptimisticOutgoingMessage) -> Bool {
        lhs.id == rhs.id
            && lhs.status == rhs.status
            && lhs.text == rhs.text
            && lhs.createdAt == rhs.createdAt
            && lhs.attachments == rhs.attachments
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
    public let sideThreads: [RemoteSideThreadDTO]
    public let unchanged: Bool?
    public let stamp: String?

    public let hasLsOnlineField: Bool
    public let hasLiveStateField: Bool
    public let hasWaitingForUserLockedField: Bool
    public let hasSideThreadsField: Bool
    public let hasActiveActivityField: Bool

    enum CodingKeys: String, CodingKey {
        case ok, scopeKey, coordinatorId, projectName, lsOnline, waitingForUserLocked
        case liveState, activeActivity, stepCount, totalItems, hasMore, items, messages, sideThreads
        case unchanged, stamp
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
        items: [TranscriptItemDTO] = [],
        sideThreads: [RemoteSideThreadDTO] = [],
        unchanged: Bool? = nil,
        stamp: String? = nil,
        hasLsOnlineField: Bool? = nil,
        hasLiveStateField: Bool = true,
        hasWaitingForUserLockedField: Bool? = nil,
        hasSideThreadsField: Bool? = nil,
        hasActiveActivityField: Bool? = nil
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
        self.sideThreads = sideThreads
        self.unchanged = unchanged
        self.stamp = stamp
        self.hasLsOnlineField = hasLsOnlineField ?? (lsOnline || unchanged != true)
        self.hasLiveStateField = hasLiveStateField
        self.hasWaitingForUserLockedField = hasWaitingForUserLockedField ?? (waitingForUserLocked || unchanged != true)
        self.hasSideThreadsField = hasSideThreadsField ?? (!sideThreads.isEmpty || unchanged != true)
        self.hasActiveActivityField = hasActiveActivityField ?? (!activeActivity.isEmpty || unchanged != true)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.scopeKey = try c.decodeIfPresent(String.self, forKey: .scopeKey) ?? ""
        self.coordinatorId = try c.decodeIfPresent(String.self, forKey: .coordinatorId) ?? ""
        self.projectName = try c.decodeIfPresent(String.self, forKey: .projectName) ?? "Project"
        let decodedLsOnline = try c.decodeIfPresent(Bool.self, forKey: .lsOnline)
        self.hasLsOnlineField = (decodedLsOnline != nil)
        self.lsOnline = decodedLsOnline ?? false
        let decodedLive = try c.decodeIfPresent(CoordinatorLiveDTO.self, forKey: .liveState)
        let live = decodedLive ?? CoordinatorLiveDTO()
        self.liveState = live
        self.hasLiveStateField = (decodedLive != nil)
        let decodedLocked = try c.decodeIfPresent(Bool.self, forKey: .waitingForUserLocked)
        self.hasWaitingForUserLockedField = (decodedLocked != nil) || (decodedLive != nil)
        self.waitingForUserLocked = decodedLocked ?? live.waitingForUserLocked
        let decodedActivity = try c.decodeIfPresent(String.self, forKey: .activeActivity)
        self.hasActiveActivityField = (decodedActivity != nil)
        self.activeActivity = decodedActivity ?? ""
        self.stepCount = try c.decodeIfPresent(Int.self, forKey: .stepCount) ?? 0
        let decodedItems = try c.decodeIfPresent([TranscriptItemDTO].self, forKey: .items)
        let fallbackMessages = try c.decodeIfPresent([TranscriptItemDTO].self, forKey: .messages)
        let finalItems: [TranscriptItemDTO]
        if let decodedItems, !decodedItems.isEmpty {
            finalItems = decodedItems
        } else if let fallbackMessages, !fallbackMessages.isEmpty {
            finalItems = fallbackMessages
        } else {
            finalItems = decodedItems ?? fallbackMessages ?? []
        }
        self.items = finalItems
        self.totalItems = try c.decodeIfPresent(Int.self, forKey: .totalItems) ?? finalItems.count
        self.hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
        let decodedSideThreads = try c.decodeIfPresent([RemoteSideThreadDTO].self, forKey: .sideThreads)
        self.hasSideThreadsField = (decodedSideThreads != nil)
        self.sideThreads = decodedSideThreads ?? []
        self.unchanged = try c.decodeIfPresent(Bool.self, forKey: .unchanged)
        self.stamp = try c.decodeIfPresent(String.self, forKey: .stamp)
    }

    public static func == (lhs: CoordinatorMessagesResponse, rhs: CoordinatorMessagesResponse) -> Bool {
        lhs.ok == rhs.ok
            && lhs.scopeKey == rhs.scopeKey
            && lhs.coordinatorId == rhs.coordinatorId
            && lhs.projectName == rhs.projectName
            && lhs.lsOnline == rhs.lsOnline
            && lhs.waitingForUserLocked == rhs.waitingForUserLocked
            && lhs.liveState == rhs.liveState
            && lhs.activeActivity == rhs.activeActivity
            && lhs.stepCount == rhs.stepCount
            && lhs.totalItems == rhs.totalItems
            && lhs.hasMore == rhs.hasMore
            && lhs.items == rhs.items
            && lhs.sideThreads == rhs.sideThreads
            && lhs.unchanged == rhs.unchanged
            && lhs.stamp == rhs.stamp
    }
}

public struct ThreadMessagesResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let hostName: String
    public let lsOnline: Bool
    public let scopeKey: String
    public let coordinatorId: String
    public let threadId: String
    public let localId: String
    public let conversationId: String
    public let title: String
    public let engine: String
    public let status: String
    public let liveState: CoordinatorLiveDTO
    public let messages: [TranscriptItemDTO]
    public let unchanged: Bool?
    public let stamp: String?

    public let hasLsOnlineField: Bool
    public let hasLiveStateField: Bool
    public let hasStatusField: Bool

    enum CodingKeys: String, CodingKey {
        case ok, hostName, lsOnline, scopeKey, coordinatorId, threadId, localId
        case conversationId, title, engine, status, liveState, messages, items
        case unchanged, stamp
    }

    public init(
        ok: Bool = true,
        hostName: String = "APT Host",
        lsOnline: Bool = true,
        scopeKey: String,
        coordinatorId: String = "",
        threadId: String,
        localId: String = "",
        conversationId: String = "",
        title: String = "",
        engine: String = "antigravity",
        status: String = "idle",
        liveState: CoordinatorLiveDTO = CoordinatorLiveDTO(),
        messages: [TranscriptItemDTO] = [],
        unchanged: Bool? = nil,
        stamp: String? = nil,
        hasLsOnlineField: Bool? = nil,
        hasLiveStateField: Bool = true,
        hasStatusField: Bool? = nil
    ) {
        self.ok = ok
        self.hostName = hostName
        self.lsOnline = lsOnline
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.threadId = threadId
        self.localId = localId
        self.conversationId = conversationId
        self.title = title
        self.engine = engine
        self.status = status
        self.liveState = liveState
        self.messages = messages
        self.unchanged = unchanged
        self.stamp = stamp
        self.hasLsOnlineField = hasLsOnlineField ?? (lsOnline || unchanged != true)
        self.hasLiveStateField = hasLiveStateField
        self.hasStatusField = hasStatusField ?? (!status.isEmpty || unchanged != true)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.hostName = try c.decodeIfPresent(String.self, forKey: .hostName) ?? "APT Host"
        let decodedLsOnline = try c.decodeIfPresent(Bool.self, forKey: .lsOnline)
        self.hasLsOnlineField = (decodedLsOnline != nil)
        self.lsOnline = decodedLsOnline ?? false
        self.scopeKey = try c.decodeIfPresent(String.self, forKey: .scopeKey) ?? ""
        self.coordinatorId = try c.decodeIfPresent(String.self, forKey: .coordinatorId) ?? ""
        let decodedThreadId = try c.decodeIfPresent(String.self, forKey: .threadId) ?? ""
        let decodedLocalId = try c.decodeIfPresent(String.self, forKey: .localId) ?? decodedThreadId
        self.threadId = decodedThreadId
        self.localId = decodedLocalId
        self.conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId) ?? ""
        let decodedTitle = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        self.title = decodedTitle.isEmpty ? decodedLocalId : decodedTitle
        self.engine = try c.decodeIfPresent(String.self, forKey: .engine) ?? "antigravity"
        let decodedStatus = try c.decodeIfPresent(String.self, forKey: .status)
        self.hasStatusField = (decodedStatus != nil)
        self.status = decodedStatus ?? "idle"
        let decodedLive = try c.decodeIfPresent(CoordinatorLiveDTO.self, forKey: .liveState)
        self.hasLiveStateField = (decodedLive != nil)
        self.liveState = decodedLive ?? CoordinatorLiveDTO()
        let decodedMessages = try c.decodeIfPresent([TranscriptItemDTO].self, forKey: .messages)
        let fallbackItems = try c.decodeIfPresent([TranscriptItemDTO].self, forKey: .items)
        if let decodedMessages, !decodedMessages.isEmpty {
            self.messages = decodedMessages
        } else if let fallbackItems, !fallbackItems.isEmpty {
            self.messages = fallbackItems
        } else {
            self.messages = decodedMessages ?? fallbackItems ?? []
        }
        self.unchanged = try c.decodeIfPresent(Bool.self, forKey: .unchanged)
        self.stamp = try c.decodeIfPresent(String.self, forKey: .stamp)
    }

    public static func == (lhs: ThreadMessagesResponse, rhs: ThreadMessagesResponse) -> Bool {
        lhs.ok == rhs.ok
            && lhs.hostName == rhs.hostName
            && lhs.lsOnline == rhs.lsOnline
            && lhs.scopeKey == rhs.scopeKey
            && lhs.coordinatorId == rhs.coordinatorId
            && lhs.threadId == rhs.threadId
            && lhs.localId == rhs.localId
            && lhs.conversationId == rhs.conversationId
            && lhs.title == rhs.title
            && lhs.engine == rhs.engine
            && lhs.status == rhs.status
            && lhs.liveState == rhs.liveState
            && lhs.messages == rhs.messages
            && lhs.unchanged == rhs.unchanged
            && lhs.stamp == rhs.stamp
    }
}

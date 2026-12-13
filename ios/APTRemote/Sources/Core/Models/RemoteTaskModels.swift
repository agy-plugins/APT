import Foundation

public enum ExecutionEngine: String, Codable, Sendable, CaseIterable, Identifiable {
    case antigravity
    case codex
    case claude

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .antigravity: return "Antigravity"
        case .codex: return "Codex CLI"
        case .claude: return "Claude Code"
        }
    }

    public var shortTag: String {
        switch self {
        case .antigravity: return "AGY"
        case .codex: return "Codex"
        case .claude: return "Claude"
        }
    }

    public var requiresLsOnline: Bool {
        self == .antigravity
    }
}

public enum ThreadDispatchMode: String, Codable, Sendable, CaseIterable, Identifiable {
    case worktree
    case readonly
    case review

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .worktree: return "Worktree 隔离修改"
        case .readonly: return "Readonly 只读检查"
        case .review: return "Review 代码审查"
        }
    }

    public var defaultCreateWorktree: Bool {
        self == .worktree
    }
}

public enum RemoteTaskStatus: String, Codable, Sendable, CaseIterable {
    case active
    case blocked
    case completed
    case archived

    public var displayName: String {
        switch self {
        case .active: return "进行中"
        case .blocked: return "阻塞"
        case .completed: return "已完成"
        case .archived: return "已归档"
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self))?.lowercased() ?? "active"
        self = RemoteTaskStatus(rawValue: raw) ?? .active
    }
}

public struct TaskRoadmapSummaryDTO: Codable, Sendable, Equatable {
    public let done: Int
    public let total: Int
    public let nextTodo: String?
    public let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case done, total, nextTodo, updatedAt
    }

    public init(done: Int = 0, total: Int = 0, nextTodo: String? = nil, updatedAt: String? = nil) {
        self.done = done
        self.total = total
        self.nextTodo = nextTodo
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.done = try c.decodeIfPresent(Int.self, forKey: .done) ?? 0
        self.total = try c.decodeIfPresent(Int.self, forKey: .total) ?? 0
        let rawNext = try c.decodeIfPresent(String.self, forKey: .nextTodo)
        self.nextTodo = (rawNext?.isEmpty == true) ? nil : rawNext
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct TaskThreadCountsDTO: Codable, Sendable, Equatable {
    public let total: Int
    public let active: Int
    public let running: Int
    public let waiting: Int
    public let idle: Int
    public let archived: Int
    public let pendingWorktree: Int

    enum CodingKeys: String, CodingKey {
        case total, active, running, waiting, idle, archived, pendingWorktree
    }

    public init(
        total: Int = 0,
        active: Int = 0,
        running: Int = 0,
        waiting: Int = 0,
        idle: Int = 0,
        archived: Int = 0,
        pendingWorktree: Int = 0
    ) {
        self.total = total
        self.active = active
        self.running = running
        self.waiting = waiting
        self.idle = idle
        self.archived = archived
        self.pendingWorktree = pendingWorktree
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.total = try c.decodeIfPresent(Int.self, forKey: .total) ?? 0
        self.active = try c.decodeIfPresent(Int.self, forKey: .active) ?? 0
        self.running = try c.decodeIfPresent(Int.self, forKey: .running) ?? 0
        self.waiting = try c.decodeIfPresent(Int.self, forKey: .waiting) ?? 0
        self.idle = try c.decodeIfPresent(Int.self, forKey: .idle) ?? 0
        self.archived = try c.decodeIfPresent(Int.self, forKey: .archived) ?? 0
        self.pendingWorktree = try c.decodeIfPresent(Int.self, forKey: .pendingWorktree) ?? 0
    }
}

public struct TaskThreadRefDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String { threadId }
    public let threadId: String
    public let localId: String
    public let conversationId: String
    public let title: String
    public let engine: String
    public let runState: String
    public let branch: String
    public let archived: Bool
    public let summary: String
    public let worktreePath: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case threadId, localId, displayId, conversationId, title, engine, runState
        case branch, archived, summary, lastSummary, completionSummary, worktreePath, updatedAt
    }

    public init(
        threadId: String,
        localId: String,
        conversationId: String = "",
        title: String,
        engine: String = "antigravity",
        runState: String = "RUN_STATE_IDLE",
        branch: String = "",
        archived: Bool = false,
        summary: String = "",
        worktreePath: String = "",
        updatedAt: String = ""
    ) {
        self.threadId = threadId
        self.localId = localId
        self.conversationId = conversationId
        self.title = title
        self.engine = engine
        self.runState = runState
        self.branch = branch
        self.archived = archived
        self.summary = summary
        self.worktreePath = worktreePath
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tid = try c.decode(String.self, forKey: .threadId)
        self.threadId = tid
        let loc = try c.decodeIfPresent(String.self, forKey: .localId)
        let disp = try c.decodeIfPresent(String.self, forKey: .displayId)
        self.localId = (loc?.isEmpty == false ? loc : disp) ?? tid
        self.conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId) ?? ""
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? tid
        self.engine = try c.decodeIfPresent(String.self, forKey: .engine) ?? "antigravity"
        self.runState = try c.decodeIfPresent(String.self, forKey: .runState) ?? "RUN_STATE_IDLE"
        self.branch = try c.decodeIfPresent(String.self, forKey: .branch) ?? ""
        self.archived = try c.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        let sum = try c.decodeIfPresent(String.self, forKey: .summary)
        let compSum = try c.decodeIfPresent(String.self, forKey: .completionSummary)
        let lastSum = try c.decodeIfPresent(String.self, forKey: .lastSummary)
        self.summary = (sum?.isEmpty == false ? sum : (compSum?.isEmpty == false ? compSum : lastSum)) ?? ""
        self.worktreePath = try c.decodeIfPresent(String.self, forKey: .worktreePath) ?? ""
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(threadId, forKey: .threadId)
        try c.encode(localId, forKey: .localId)
        try c.encode(conversationId, forKey: .conversationId)
        try c.encode(title, forKey: .title)
        try c.encode(engine, forKey: .engine)
        try c.encode(runState, forKey: .runState)
        try c.encode(branch, forKey: .branch)
        try c.encode(archived, forKey: .archived)
        try c.encode(summary, forKey: .summary)
        try c.encode(worktreePath, forKey: .worktreePath)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

public struct TaskDocDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String { docId ?? target }
    public let docId: String?
    public let kind: String
    public let title: String
    public let target: String

    enum CodingKeys: String, CodingKey {
        case docId, id, kind, title, label, target
    }

    public init(docId: String? = nil, kind: String = "doc", title: String, target: String) {
        self.docId = docId
        self.kind = kind
        self.title = title
        self.target = target
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawDocId = try c.decodeIfPresent(String.self, forKey: .docId)
        let rawId = try c.decodeIfPresent(String.self, forKey: .id)
        self.docId = rawDocId ?? rawId
        self.kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "doc"
        let tgt = try c.decodeIfPresent(String.self, forKey: .target) ?? ""
        self.target = tgt
        let t = try c.decodeIfPresent(String.self, forKey: .title)
        let l = try c.decodeIfPresent(String.self, forKey: .label)
        self.title = (t?.isEmpty == false ? t : (l?.isEmpty == false ? l : tgt)) ?? tgt
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(docId, forKey: .docId)
        try c.encode(kind, forKey: .kind)
        try c.encode(title, forKey: .title)
        try c.encode(target, forKey: .target)
    }
}

public struct TaskTodoItemDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String {
        if let lineHash, !lineHash.isEmpty { return "\(lineHash)-\(index)" }
        return "todo-\(index)"
    }
    public let index: Int
    public let lineHash: String?
    public let selector: String?
    public let text: String
    public let checked: Bool
    public let depth: Int?
    public let sectionHeading: String?

    enum CodingKeys: String, CodingKey {
        case index, todoIndex, lineHash, selector, text, checked, depth, sectionHeading
    }

    public init(
        index: Int,
        lineHash: String? = nil,
        selector: String? = nil,
        text: String,
        checked: Bool,
        depth: Int? = 0,
        sectionHeading: String? = nil
    ) {
        self.index = index
        self.lineHash = lineHash
        self.selector = selector
        self.text = text
        self.checked = checked
        self.depth = depth
        self.sectionHeading = sectionHeading
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let idx = try c.decodeIfPresent(Int.self, forKey: .index)
        let tidx = try c.decodeIfPresent(Int.self, forKey: .todoIndex)
        self.index = idx ?? tidx ?? 0
        self.lineHash = try c.decodeIfPresent(String.self, forKey: .lineHash)
        self.selector = try c.decodeIfPresent(String.self, forKey: .selector)
        self.text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        self.checked = try c.decodeIfPresent(Bool.self, forKey: .checked) ?? false
        self.depth = try c.decodeIfPresent(Int.self, forKey: .depth)
        self.sectionHeading = try c.decodeIfPresent(String.self, forKey: .sectionHeading)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(index, forKey: .index)
        try c.encodeIfPresent(lineHash, forKey: .lineHash)
        try c.encodeIfPresent(selector, forKey: .selector)
        try c.encode(text, forKey: .text)
        try c.encode(checked, forKey: .checked)
        try c.encodeIfPresent(depth, forKey: .depth)
        try c.encodeIfPresent(sectionHeading, forKey: .sectionHeading)
    }
}

public struct RemoteTaskDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String { taskKey }
    public let taskKey: String
    public let localId: String
    public let scopeKey: String
    public let coordinatorId: String
    public let projectName: String
    public let title: String
    public let status: RemoteTaskStatus
    public let issueRef: String
    public let labels: [String]
    public let summary: String
    public let briefPath: String
    public let roadmapSummary: TaskRoadmapSummaryDTO?
    public let docs: [TaskDocDTO]
    public let threadIds: [String]
    public let threads: [TaskThreadRefDTO]?
    public let counts: TaskThreadCountsDTO?
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case taskKey, localId, id, scopeKey, workspaceKey, coordinatorId, projectName
        case title, status, issueRef, labels, summary, briefPath
        case roadmapSummary, docs, threadIds, threads, counts, updatedAt
    }

    public init(
        taskKey: String,
        localId: String,
        scopeKey: String,
        coordinatorId: String,
        projectName: String,
        title: String,
        status: RemoteTaskStatus = .active,
        issueRef: String = "",
        labels: [String] = [],
        summary: String = "",
        briefPath: String = "",
        roadmapSummary: TaskRoadmapSummaryDTO? = nil,
        docs: [TaskDocDTO] = [],
        threadIds: [String] = [],
        threads: [TaskThreadRefDTO]? = nil,
        counts: TaskThreadCountsDTO? = nil,
        updatedAt: String = ""
    ) {
        self.taskKey = taskKey
        self.localId = localId
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectName = projectName
        self.title = title
        self.status = status
        self.issueRef = issueRef
        self.labels = labels
        self.summary = summary
        self.briefPath = briefPath
        self.roadmapSummary = roadmapSummary
        self.docs = docs
        self.threadIds = threadIds
        self.threads = threads
        self.counts = counts
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let key = try c.decodeIfPresent(String.self, forKey: .taskKey)
        let lid = try c.decodeIfPresent(String.self, forKey: .localId)
        let rawId = try c.decodeIfPresent(String.self, forKey: .id)
        self.taskKey = key ?? lid ?? rawId ?? ""
        let resolvedLocalId = lid ?? rawId ?? key ?? ""
        self.localId = resolvedLocalId
        let sk = try c.decodeIfPresent(String.self, forKey: .scopeKey)
        let wk = try c.decodeIfPresent(String.self, forKey: .workspaceKey)
        self.scopeKey = sk ?? wk ?? ""
        self.coordinatorId = try c.decodeIfPresent(String.self, forKey: .coordinatorId) ?? ""
        self.projectName = try c.decodeIfPresent(String.self, forKey: .projectName) ?? "Project"
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? resolvedLocalId
        self.status = try c.decodeIfPresent(RemoteTaskStatus.self, forKey: .status) ?? .active
        self.issueRef = try c.decodeIfPresent(String.self, forKey: .issueRef) ?? ""
        self.labels = try c.decodeIfPresent([String].self, forKey: .labels) ?? []
        self.summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        self.briefPath = try c.decodeIfPresent(String.self, forKey: .briefPath) ?? ""
        self.roadmapSummary = try c.decodeIfPresent(TaskRoadmapSummaryDTO.self, forKey: .roadmapSummary)
        self.docs = try c.decodeIfPresent([TaskDocDTO].self, forKey: .docs) ?? []
        self.threadIds = try c.decodeIfPresent([String].self, forKey: .threadIds) ?? []
        self.threads = try c.decodeIfPresent([TaskThreadRefDTO].self, forKey: .threads)
        self.counts = try c.decodeIfPresent(TaskThreadCountsDTO.self, forKey: .counts)
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(taskKey, forKey: .taskKey)
        try c.encode(localId, forKey: .localId)
        try c.encode(scopeKey, forKey: .scopeKey)
        try c.encode(coordinatorId, forKey: .coordinatorId)
        try c.encode(projectName, forKey: .projectName)
        try c.encode(title, forKey: .title)
        try c.encode(status, forKey: .status)
        try c.encode(issueRef, forKey: .issueRef)
        try c.encode(labels, forKey: .labels)
        try c.encode(summary, forKey: .summary)
        try c.encode(briefPath, forKey: .briefPath)
        try c.encodeIfPresent(roadmapSummary, forKey: .roadmapSummary)
        try c.encode(docs, forKey: .docs)
        try c.encode(threadIds, forKey: .threadIds)
        try c.encodeIfPresent(threads, forKey: .threads)
        try c.encodeIfPresent(counts, forKey: .counts)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

public struct TasksListResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let total: Int
    public let tasks: [RemoteTaskDTO]
    public let scopeKey: String?
    public let coordinatorId: String?
    public let projectName: String?

    enum CodingKeys: String, CodingKey {
        case ok, total, tasks, scopeKey, coordinatorId, projectName
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        let list = try c.decodeIfPresent([RemoteTaskDTO].self, forKey: .tasks) ?? []
        self.tasks = list
        self.total = try c.decodeIfPresent(Int.self, forKey: .total) ?? list.count
        self.scopeKey = try c.decodeIfPresent(String.self, forKey: .scopeKey)
        self.coordinatorId = try c.decodeIfPresent(String.self, forKey: .coordinatorId)
        self.projectName = try c.decodeIfPresent(String.self, forKey: .projectName)
    }
}

/// 16. GET /_r/api/v1/tasks/dossier
public struct TaskDossierDTO: Codable, Sendable, Equatable {
    public let exists: Bool
    public let briefPath: String
    public let contentSha256: String
    public let roadmapSummary: TaskRoadmapSummaryDTO?
    public let todos: [TaskTodoItemDTO]
    public let hasTodosSection: Bool
    public let docs: [TaskDocDTO]
    public let content: String?
    public let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case exists, briefPath, contentSha256, roadmapSummary, todos, hasTodosSection, docs, content, updatedAt
    }

    public init(
        exists: Bool,
        briefPath: String = "",
        contentSha256: String = "",
        roadmapSummary: TaskRoadmapSummaryDTO? = nil,
        todos: [TaskTodoItemDTO] = [],
        hasTodosSection: Bool = false,
        docs: [TaskDocDTO] = [],
        content: String? = nil,
        updatedAt: String? = nil
    ) {
        self.exists = exists
        self.briefPath = briefPath
        self.contentSha256 = contentSha256
        self.roadmapSummary = roadmapSummary
        self.todos = todos
        self.hasTodosSection = hasTodosSection
        self.docs = docs
        self.content = content
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.exists = try c.decodeIfPresent(Bool.self, forKey: .exists) ?? false
        self.briefPath = try c.decodeIfPresent(String.self, forKey: .briefPath) ?? ""
        self.contentSha256 = try c.decodeIfPresent(String.self, forKey: .contentSha256) ?? ""
        self.roadmapSummary = try c.decodeIfPresent(TaskRoadmapSummaryDTO.self, forKey: .roadmapSummary)
        self.todos = try c.decodeIfPresent([TaskTodoItemDTO].self, forKey: .todos) ?? []
        self.hasTodosSection = try c.decodeIfPresent(Bool.self, forKey: .hasTodosSection) ?? false
        self.docs = try c.decodeIfPresent([TaskDocDTO].self, forKey: .docs) ?? []
        self.content = try c.decodeIfPresent(String.self, forKey: .content)
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct TaskDossierResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let hostName: String
    public let scopeKey: String
    public let coordinatorId: String?
    public let projectName: String?
    public let lsOnline: Bool
    public let task: RemoteTaskDTO
    public let dossier: TaskDossierDTO
    public let timeline: [TaskThreadRefDTO]?
    public let counts: TaskThreadCountsDTO?

    enum CodingKeys: String, CodingKey {
        case ok, hostName, scopeKey, coordinatorId, projectName, lsOnline, task, dossier, timeline, counts
    }

    public init(
        ok: Bool = true,
        hostName: String,
        scopeKey: String,
        coordinatorId: String? = nil,
        projectName: String? = nil,
        lsOnline: Bool,
        task: RemoteTaskDTO,
        dossier: TaskDossierDTO,
        timeline: [TaskThreadRefDTO]? = nil,
        counts: TaskThreadCountsDTO? = nil
    ) {
        self.ok = ok
        self.hostName = hostName
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectName = projectName
        self.lsOnline = lsOnline
        self.task = task
        self.dossier = dossier
        self.timeline = timeline
        self.counts = counts
    }
}

/// 17. POST /_r/api/v1/tasks/action（纯 DB/FS 操作，支持 LS 离线）
public enum TaskActionKind: String, Codable, Sendable {
    case create
    case update
    case complete
    case reopen
    case archive
    case linkThread = "link_thread"
    case unlinkThread = "unlink_thread"
}

public struct TaskActionRequest: Encodable, Sendable, Equatable {
    public let action: TaskActionKind
    public let workspaceKey: String
    public let coordinatorId: String
    public let taskId: String?
    public let title: String?
    public let issueRef: String?
    public let labels: [String]?
    public let summary: String?
    public let threadId: String?
    public let archiveThreads: Bool?

    public init(
        action: TaskActionKind,
        workspaceKey: String,
        coordinatorId: String,
        taskId: String? = nil,
        title: String? = nil,
        issueRef: String? = nil,
        labels: [String]? = nil,
        summary: String? = nil,
        threadId: String? = nil,
        archiveThreads: Bool? = nil
    ) {
        self.action = action
        self.workspaceKey = workspaceKey
        self.coordinatorId = coordinatorId
        self.taskId = taskId
        self.title = title
        self.issueRef = issueRef
        self.labels = labels
        self.summary = summary
        self.threadId = threadId
        self.archiveThreads = archiveThreads
    }
}

public struct TaskActionResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let action: String
    public let scopeKey: String
    public let task: RemoteTaskDTO?
}

/// 18. POST /_r/api/v1/tasks/dossier/action（按动作精确区分 LS 离线可用性）
public enum TaskDossierActionKind: String, Codable, Sendable {
    // 纯 FS/DB 动作：允许 LS 离线正常执行
    case initDossier = "init"
    case upsertBrief = "upsert_brief"
    case toggleTodo = "toggle_todo"
    case addTodo = "add_todo"
    case editTodo = "edit_todo"
    case deleteTodo = "delete_todo"
    case reorderTodo = "reorder_todo"
    case attachDoc = "attach_doc"
    case detachDoc = "detach_doc"
    // 总控投递动作：严格强检 LS 在线，离线返回 503 LS_OFFLINE
    case refreshByCoordinator = "refresh_by_coordinator"
    case advanceTodos = "advance_todos"

    public var requiresLsOnline: Bool {
        self == .refreshByCoordinator || self == .advanceTodos
    }
}

public struct TaskDossierActionRequest: Encodable, Sendable, Equatable {
    public let action: TaskDossierActionKind
    public let workspaceKey: String
    public let coordinatorId: String
    public let taskId: String
    public let expectedBaseSha256: String?
    public let lineHash: String?
    public let todoIndex: Int?
    public let todoIndices: [Int]?
    public let todoLineHashes: [String]?
    public let checked: Bool?
    public let text: String?
    public let content: String?
    public let target: String?
    public let docKind: String?
    public let docId: String?
    public let title: String?
    public let note: String?
    public let message: String?

    public init(
        action: TaskDossierActionKind,
        workspaceKey: String,
        coordinatorId: String,
        taskId: String,
        expectedBaseSha256: String? = nil,
        lineHash: String? = nil,
        todoIndex: Int? = nil,
        todoIndices: [Int]? = nil,
        todoLineHashes: [String]? = nil,
        checked: Bool? = nil,
        text: String? = nil,
        content: String? = nil,
        target: String? = nil,
        docKind: String? = nil,
        docId: String? = nil,
        title: String? = nil,
        note: String? = nil,
        message: String? = nil
    ) {
        self.action = action
        self.workspaceKey = workspaceKey
        self.coordinatorId = coordinatorId
        self.taskId = taskId
        self.expectedBaseSha256 = expectedBaseSha256
        self.lineHash = lineHash
        self.todoIndex = todoIndex
        self.todoIndices = todoIndices
        self.todoLineHashes = todoLineHashes
        self.checked = checked
        self.text = text
        self.content = content
        self.target = target
        self.docKind = docKind
        self.docId = docId
        self.title = title
        self.note = note
        self.message = message
    }
}

public struct TaskDossierActionResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let action: String
    public let scopeKey: String
    public let task: RemoteTaskDTO?
    public let dossier: TaskDossierDTO?
    public let currentSha256: String?
    public let sentCount: Int?
}

public struct DispatchThreadRequest: Encodable, Sendable, Equatable {
    public let coordinatorId: String
    public let workspaceKey: String
    public let title: String
    public let taskPrompt: String
    public let threadType: ThreadDispatchMode
    public let createWorktree: Bool
    public let engine: ExecutionEngine?
    public let taskId: String?
    public let branch: String?
    public let baseRef: String?

    public init(
        coordinatorId: String,
        workspaceKey: String,
        title: String,
        taskPrompt: String,
        threadType: ThreadDispatchMode,
        createWorktree: Bool,
        engine: ExecutionEngine? = nil,
        taskId: String? = nil,
        branch: String? = nil,
        baseRef: String? = nil
    ) {
        self.coordinatorId = coordinatorId
        self.workspaceKey = workspaceKey
        self.title = title
        self.taskPrompt = taskPrompt
        self.threadType = threadType
        self.createWorktree = createWorktree
        self.engine = engine
        self.taskId = taskId
        self.branch = branch
        self.baseRef = baseRef
    }
}

public struct DispatchThreadResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let engine: String
    public let scopeKey: String
    public let coordinatorId: String
    public let thread: TaskThreadRefDTO?
}

public enum LeadingSlashCommand: String, CaseIterable, Sendable, Identifiable {
    case none = ""
    case goal = "/goal"
    case plan = "/plan"
    case grillMe = "/grill-me"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .none: return "默认直推"
        case .goal: return "/goal 深度长跑"
        case .plan: return "/plan 方案规划"
        case .grillMe: return "/grill-me 对齐追问"
        }
    }

    public var badgeLabel: String {
        switch self {
        case .none: return "无前缀"
        case .goal: return "/goal"
        case .plan: return "/plan"
        case .grillMe: return "/grill-me"
        }
    }
}

public struct TodoAdvanceRequest: Encodable, Sendable, Equatable {
    public let coordinatorId: String
    public let workspaceKey: String
    public let taskId: String?
    public let todoIndices: [Int]?
    public let todoLineHashes: [String]?
    public let note: String?
    public let message: String?

    public init(
        coordinatorId: String,
        workspaceKey: String,
        taskId: String? = nil,
        todoIndices: [Int]? = nil,
        todoLineHashes: [String]? = nil,
        note: String? = nil,
        message: String? = nil
    ) {
        self.coordinatorId = coordinatorId
        self.workspaceKey = workspaceKey
        self.taskId = taskId
        self.todoIndices = todoIndices
        self.todoLineHashes = todoLineHashes
        self.note = note
        self.message = message
    }
}

public struct TodoAdvanceResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let scopeKey: String?
    public let coordinatorId: String?
    public let sentCount: Int?
}

import Foundation
import Observation

public enum RootDestination: String, CaseIterable, Identifiable, Sendable {
    case inbox
    case tasks
    case chat
    case board

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .inbox: return "收件箱"
        case .tasks: return "任务"
        case .chat: return "总控"
        case .board: return "看板"
        }
    }

    public var systemImage: String {
        switch self {
        case .inbox: return "tray.full"
        case .tasks: return "checklist"
        case .chat: return "bubble.left.and.text.bubble.right"
        case .board: return "rectangle.3.group"
        }
    }

    public var activeSystemImage: String {
        switch self {
        case .inbox: return "tray.full.fill"
        case .tasks: return "checklist.checked"
        case .chat: return "bubble.left.and.text.bubble.right.fill"
        case .board: return "rectangle.3.group.fill"
        }
    }
}

public enum AppPushRoute: Hashable, Sendable {
    case taskDetail(hostId: UUID, scopeKey: String, coordinatorId: String, taskId: String)
    case chatDetail(hostId: UUID, scopeKey: String, coordinatorId: String, projectName: String)
    case threadDetail(hostId: UUID, scopeKey: String, coordinatorId: String, threadId: String, titleHint: String)
}

public struct BoardFocusContext: Identifiable, Sendable, Equatable {
    public var id: String { "\(hostId.uuidString)::\(scopeKey)::\(coordinatorId)" }
    public let hostId: UUID
    public let scopeKey: String
    public let coordinatorId: String
    public let workspacePath: String
    public let projectName: String

    public init(
        hostId: UUID,
        scopeKey: String,
        coordinatorId: String,
        workspacePath: String,
        projectName: String
    ) {
        self.hostId = hostId
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.workspacePath = workspacePath
        self.projectName = projectName
    }
}

public struct DispatchSheetContext: Identifiable, Sendable, Equatable {
    public var id: String { "\(hostId.uuidString)::\(scopeKey)::\(taskId ?? "")" }
    public let hostId: UUID
    public let scopeKey: String
    public let coordinatorId: String
    public let projectName: String
    public let taskId: String?

    public init(
        hostId: UUID,
        scopeKey: String,
        coordinatorId: String,
        projectName: String,
        taskId: String? = nil
    ) {
        self.hostId = hostId
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectName = projectName
        self.taskId = taskId
    }
}

public struct StreamingResourceRequest: Identifiable, Hashable, Sendable {
    public var id: String { "\(hostId.uuidString)::\(scopeKey)::\(uri)" }
    public let hostId: UUID
    public let scopeKey: String
    public let uri: String
    public let displayName: String
    public let mimeTypeHint: String?
    public let categoryHint: HostFileCategory?

    public init(
        hostId: UUID,
        scopeKey: String,
        uri: String,
        displayName: String? = nil,
        mimeTypeHint: String? = nil,
        categoryHint: HostFileCategory? = nil
    ) {
        self.hostId = hostId
        self.scopeKey = scopeKey
        self.uri = uri
        let cleanName = displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.displayName = (cleanName?.isEmpty == false) ? (cleanName ?? "") : HostFileCategory.displayFileName(from: uri)
        self.mimeTypeHint = mimeTypeHint
        self.categoryHint = categoryHint
    }

    public var resolvedCategory: HostFileCategory {
        categoryHint ?? HostFileCategory.infer(uri: uri, mimeType: mimeTypeHint, name: displayName)
    }
}

public struct HostFilesBrowserContext: Identifiable, Hashable, Sendable {
    public var id: String { "\(hostId.uuidString)::\(scopeKey)::\(initialUri ?? "")" }
    public let hostId: UUID
    public let scopeKey: String
    public let projectName: String
    public let initialUri: String?

    public init(
        hostId: UUID,
        scopeKey: String,
        projectName: String,
        initialUri: String? = nil
    ) {
        self.hostId = hostId
        self.scopeKey = scopeKey
        self.projectName = projectName
        self.initialUri = initialUri
    }
}

public enum PendingPairRequest: Equatable, Sendable {
    case newHost
    case replace(UUID)
}

@MainActor
@Observable
public final class AppRouter {
    public var selectedDestination: RootDestination = .inbox
    public var inboxPath: [AppPushRoute] = []
    public var tasksPath: [AppPushRoute] = []
    public var chatPath: [AppPushRoute] = []
    public var isSceneActive: Bool = true

    public var isHostSwitcherPresented: Bool = false
    public var hostDetailTarget: HostProfile?
    public var isPairHostPresented: Bool = false
    public var pairReplacingHostId: UUID?
    public var pendingPairAfterSwitcherDismiss: PendingPairRequest?
    public var isBoardInspectorPresented: Bool = false
    public var boardFocusContext: BoardFocusContext?
    public var dispatchSheetContext: DispatchSheetContext?
    public var activeStreamingResource: StreamingResourceRequest?
    public var filesBrowserContext: HostFilesBrowserContext?
    public var externalSafariURL: URL?

    public init() {}

    public var isAtRoot: Bool {
        switch selectedDestination {
        case .inbox: return inboxPath.isEmpty
        case .tasks: return tasksPath.isEmpty
        case .chat: return chatPath.isEmpty
        case .board: return true
        }
    }

    public func resetNavigationForHostSwitch() {
        inboxPath = []
        tasksPath = []
        chatPath = []
        boardFocusContext = nil
        dispatchSheetContext = nil
        isBoardInspectorPresented = false
        hostDetailTarget = nil
        activeStreamingResource = nil
        filesBrowserContext = nil
    }

    public func pushTaskDetail(
        hostId: UUID,
        scopeKey: String,
        coordinatorId: String,
        taskId: String
    ) {
        let route = AppPushRoute.taskDetail(
            hostId: hostId,
            scopeKey: scopeKey,
            coordinatorId: coordinatorId,
            taskId: taskId
        )
        switch selectedDestination {
        case .inbox:
            inboxPath.append(route)
        case .tasks:
            tasksPath.append(route)
        case .chat, .board:
            selectedDestination = .tasks
            tasksPath = [route]
        }
    }

    public func pushChatDetail(
        hostId: UUID,
        scopeKey: String,
        coordinatorId: String,
        projectName: String
    ) {
        let route = AppPushRoute.chatDetail(
            hostId: hostId,
            scopeKey: scopeKey,
            coordinatorId: coordinatorId,
            projectName: projectName
        )
        switch selectedDestination {
        case .inbox:
            inboxPath.append(route)
        case .tasks:
            tasksPath.append(route)
        case .chat:
            chatPath.append(route)
        case .board:
            selectedDestination = .chat
            chatPath = []
        }
    }

    public func pushThreadDetail(
        hostId: UUID,
        scopeKey: String,
        coordinatorId: String,
        threadId: String,
        titleHint: String = ""
    ) {
        let cleanTitle = titleHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let route = AppPushRoute.threadDetail(
            hostId: hostId,
            scopeKey: scopeKey,
            coordinatorId: coordinatorId,
            threadId: threadId,
            titleHint: cleanTitle.isEmpty ? threadId : cleanTitle
        )
        switch selectedDestination {
        case .inbox:
            inboxPath.append(route)
        case .tasks:
            tasksPath.append(route)
        case .chat:
            chatPath.append(route)
        case .board:
            selectedDestination = .chat
            chatPath = [route]
        }
    }

    public func openBoardInspector(context: BoardFocusContext) {
        boardFocusContext = context
        isBoardInspectorPresented = true
    }

    public func openStreamingResource(
        hostId: UUID,
        scopeKey: String,
        uri: String,
        displayName: String? = nil,
        mimeTypeHint: String? = nil,
        categoryHint: HostFileCategory? = nil
    ) {
        let cleanUri = uri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanUri.isEmpty else { return }
        activeStreamingResource = StreamingResourceRequest(
            hostId: hostId,
            scopeKey: scopeKey,
            uri: cleanUri,
            displayName: displayName,
            mimeTypeHint: mimeTypeHint,
            categoryHint: categoryHint
        )
    }

    public func openFilesBrowser(
        hostId: UUID,
        scopeKey: String,
        projectName: String,
        initialUri: String? = nil
    ) {
        filesBrowserContext = HostFilesBrowserContext(
            hostId: hostId,
            scopeKey: scopeKey,
            projectName: projectName,
            initialUri: initialUri
        )
    }

    public func presentPairSheet(replacingHostId: UUID? = nil) {
        pairReplacingHostId = replacingHostId
        isPairHostPresented = true
    }

    public func flushPendingPairAfterSwitcherDismiss() {
        guard let pending = pendingPairAfterSwitcherDismiss else { return }
        pendingPairAfterSwitcherDismiss = nil
        switch pending {
        case .newHost:
            presentPairSheet(replacingHostId: nil)
        case .replace(let hostId):
            presentPairSheet(replacingHostId: hostId)
        }
    }

    public func presentDispatchSheet(context: DispatchSheetContext) {
        dispatchSheetContext = context
    }

    public func openExternalWebURL(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return
        }
        externalSafariURL = url
    }

    public func openConversationOrThreadReference(
        store: MultiHostStore,
        hostId: UUID,
        scopeKey: String,
        coordinatorId: String,
        reference: String
    ) {
        let cleanRef = reference
            .replacingOccurrences(of: "conversation://", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRef.isEmpty else { return }

        let projects = store.snapshotsByHostId[hostId]?.projects ?? []
        if let matchedProj = projects.first(where: { $0.coordinatorId == cleanRef }) {
            store.selectScope(hostId: hostId, scopeKey: matchedProj.scopeKey, coordinatorId: matchedProj.coordinatorId)
            pushChatDetail(
                hostId: hostId,
                scopeKey: matchedProj.scopeKey,
                coordinatorId: matchedProj.coordinatorId,
                projectName: matchedProj.projectName
            )
            return
        }

        let tasks = store.tasksByHostId[hostId] ?? []
        for tk in tasks {
            if let th = (tk.threads ?? []).first(where: {
                $0.threadId == cleanRef || $0.localId == cleanRef || $0.conversationId == cleanRef
            }) {
                pushThreadDetail(
                    hostId: hostId,
                    scopeKey: tk.scopeKey,
                    coordinatorId: tk.coordinatorId,
                    threadId: th.threadId,
                    titleHint: th.title.isEmpty ? th.localId : th.title
                )
                return
            }
        }

        pushThreadDetail(
            hostId: hostId,
            scopeKey: scopeKey,
            coordinatorId: coordinatorId,
            threadId: cleanRef,
            titleHint: cleanRef
        )
    }

    public func switchFromBoardToCoordinator(
        store: MultiHostStore,
        hostId: UUID,
        conversationId: String
    ) {
        isBoardInspectorPresented = false
        let cleanId = conversationId.trimmingCharacters(in: .whitespacesAndNewlines)
        let projects = store.snapshotsByHostId[hostId]?.projects ?? []
        if let matched = projects.first(where: { $0.coordinatorId == cleanId }) {
            store.selectScope(hostId: hostId, scopeKey: matched.scopeKey, coordinatorId: matched.coordinatorId)
            pushChatDetail(
                hostId: hostId,
                scopeKey: matched.scopeKey,
                coordinatorId: matched.coordinatorId,
                projectName: matched.projectName
            )
            return
        }

        let tasks = store.tasksByHostId[hostId] ?? []
        for tk in tasks {
            if let th = (tk.threads ?? []).first(where: {
                $0.conversationId == cleanId || $0.threadId == cleanId || $0.localId == cleanId
            }) {
                store.selectScope(hostId: hostId, scopeKey: tk.scopeKey, coordinatorId: tk.coordinatorId)
                pushThreadDetail(
                    hostId: hostId,
                    scopeKey: tk.scopeKey,
                    coordinatorId: tk.coordinatorId,
                    threadId: th.threadId,
                    titleHint: th.title.isEmpty ? th.localId : th.title
                )
                return
            }
        }

        // 回落：切至当前宿主机首个绑定总控并跳转对话页
        if let firstProj = projects.first {
            store.selectScope(hostId: hostId, scopeKey: firstProj.scopeKey, coordinatorId: firstProj.coordinatorId)
            pushChatDetail(
                hostId: hostId,
                scopeKey: firstProj.scopeKey,
                coordinatorId: firstProj.coordinatorId,
                projectName: firstProj.projectName
            )
        } else {
            selectedDestination = .chat
        }
    }
}

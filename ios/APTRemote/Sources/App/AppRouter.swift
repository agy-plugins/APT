import Foundation
import Observation

public enum AppPushRoute: Hashable, Sendable {
    case taskDetail(hostId: UUID, scopeKey: String, coordinatorId: String, taskId: String)
    case chatDetail(hostId: UUID, scopeKey: String, coordinatorId: String, projectName: String)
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
    public var isSceneActive: Bool = true

    public var isHostSwitcherPresented: Bool = false
    public var hostDetailTarget: HostProfile?
    public var isPairHostPresented: Bool = false
    public var pairReplacingHostId: UUID?
    public var pendingPairAfterSwitcherDismiss: PendingPairRequest?
    public var isBoardInspectorPresented: Bool = false
    public var boardFocusContext: BoardFocusContext?
    public var dispatchSheetContext: DispatchSheetContext?
    public var externalSafariURL: URL?

    public init() {}

    public var isAtRoot: Bool {
        switch selectedDestination {
        case .inbox: return inboxPath.isEmpty
        case .tasks: return tasksPath.isEmpty
        case .chat, .board: return true
        }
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
        case .chat, .board:
            selectedDestination = .chat
        }
    }

    public func openBoardInspector(context: BoardFocusContext) {
        boardFocusContext = context
        isBoardInspectorPresented = true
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

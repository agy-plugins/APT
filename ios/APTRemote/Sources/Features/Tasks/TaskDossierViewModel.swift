import Foundation
import Observation

@MainActor
@Observable
public final class TaskDossierViewModel {
    public let host: HostProfile
    public let scopeKey: String
    public let coordinatorId: String
    public let taskId: String

    public private(set) var task: RemoteTaskDTO?
    public private(set) var dossier: TaskDossierDTO?
    public private(set) var timeline: [TaskThreadRefDTO] = []
    public private(set) var lsOnline: Bool
    public private(set) var isLoading = false
    public private(set) var isMutating = false
    public private(set) var statusBannerMessage: String?
    public private(set) var errorMessage: String?

    private let client: APTRemoteClientProtocol

    public init(
        host: HostProfile,
        scopeKey: String,
        coordinatorId: String,
        taskId: String,
        initialLsOnline: Bool = true,
        client: APTRemoteClientProtocol
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.taskId = taskId
        self.lsOnline = initialLsOnline
        self.client = client
    }

    public var isControlRole: Bool {
        host.role == .control
    }

    /// 纯 FS/DB 操作（待办勾选、新增、编辑、删改、文档挂载、任务状态切换）在 LS 离线时依然可用
    public var canMutateOfflineSafe: Bool {
        isControlRole
    }

    /// 需要总控回合或 Antigravity LS 的操作（推进总控、AI 刷新档案）仅在控制角色且 LS 在线时开放
    public var canRunCoordinatorActions: Bool {
        isControlRole && lsOnline
    }

    public func loadDossier() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let res = try await client.fetchTaskDossier(
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                taskId: taskId
            )
            applyDossierResponse(res)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func performTaskLifecycle(action: TaskActionKind, archiveThreads: Bool = false) async {
        guard isControlRole else {
            errorMessage = "当前设备为只读模式，无法修改任务。"
            return
        }
        if action == .archive && archiveThreads && !lsOnline {
            errorMessage = "桌面端 Antigravity 离线，暂不支持同时归档关联线程；仅归档任务本身可离线执行。"
            return
        }
        isMutating = true
        errorMessage = nil
        statusBannerMessage = nil
        defer { isMutating = false }

        do {
            let req = TaskActionRequest(
                action: action,
                workspaceKey: scopeKey,
                coordinatorId: coordinatorId,
                taskId: taskId,
                archiveThreads: archiveThreads ? true : nil
            )
            let res = try await client.performTaskAction(host: host, request: req)
            if let updated = res.task {
                task = updated
            }
            await loadDossier()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func initDossierIfMissing() async {
        await performDossierMutation(
            action: .initDossier,
            buildRequest: { sha in
                TaskDossierActionRequest(
                    action: .initDossier,
                    workspaceKey: scopeKey,
                    coordinatorId: coordinatorId,
                    taskId: taskId,
                    expectedBaseSha256: sha.isEmpty ? nil : sha
                )
            }
        )
    }

    public func toggleTodo(_ todo: TaskTodoItemDTO) async {
        await performDossierMutation(
            action: .toggleTodo,
            buildRequest: { sha in
                TaskDossierActionRequest(
                    action: .toggleTodo,
                    workspaceKey: scopeKey,
                    coordinatorId: coordinatorId,
                    taskId: taskId,
                    expectedBaseSha256: sha.isEmpty ? nil : sha,
                    lineHash: todo.lineHash,
                    todoIndex: todo.index,
                    checked: !todo.checked
                )
            }
        )
    }

    public func addTodo(text: String) async {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        await performDossierMutation(
            action: .addTodo,
            buildRequest: { sha in
                TaskDossierActionRequest(
                    action: .addTodo,
                    workspaceKey: scopeKey,
                    coordinatorId: coordinatorId,
                    taskId: taskId,
                    expectedBaseSha256: sha.isEmpty ? nil : sha,
                    text: clean
                )
            }
        )
    }

    public func attachDoc(target: String, docKind: String, title: String?) async {
        let cleanTarget = target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTarget.isEmpty else { return }
        await performDossierMutation(
            action: .attachDoc,
            buildRequest: { sha in
                TaskDossierActionRequest(
                    action: .attachDoc,
                    workspaceKey: scopeKey,
                    coordinatorId: coordinatorId,
                    taskId: taskId,
                    expectedBaseSha256: sha.isEmpty ? nil : sha,
                    target: cleanTarget,
                    docKind: docKind,
                    title: title
                )
            }
        )
    }

    public func refreshByCoordinator() async {
        guard isControlRole else {
            errorMessage = "当前设备为只读模式，无法触发总控刷新。"
            return
        }
        guard lsOnline else {
            errorMessage = "桌面端 Antigravity 未运行（503 LS_OFFLINE），无法向总控发起档案刷新。"
            return
        }
        await performDossierMutation(
            action: .refreshByCoordinator,
            buildRequest: { sha in
                TaskDossierActionRequest(
                    action: .refreshByCoordinator,
                    workspaceKey: scopeKey,
                    coordinatorId: coordinatorId,
                    taskId: taskId,
                    expectedBaseSha256: sha.isEmpty ? nil : sha
                )
            }
        )
    }

    public func advanceTodos(
        todos: [TaskTodoItemDTO],
        command: LeadingSlashCommand,
        note: String
    ) async -> Bool {
        guard isControlRole else {
            errorMessage = "当前设备为只读模式，无法向总控推进待办。"
            return false
        }
        guard lsOnline else {
            errorMessage = "桌面端 Antigravity 未运行（503 LS_OFFLINE），无法推进待办至总控。"
            return false
        }
        guard !todos.isEmpty else {
            errorMessage = "未选中可推进的待办条目。"
            return false
        }
        let combinedNote = Self.composeAdvanceNote(command: command, note: note)
        let indices = todos.map(\.index)
        let hashes = todos.compactMap(\.lineHash)

        isMutating = true
        errorMessage = nil
        statusBannerMessage = nil
        defer { isMutating = false }

        let req = TodoAdvanceRequest(
            coordinatorId: coordinatorId,
            workspaceKey: scopeKey,
            taskId: taskId,
            todoIndices: indices,
            todoLineHashes: hashes.isEmpty ? nil : hashes,
            note: combinedNote.isEmpty ? nil : combinedNote
        )

        do {
            _ = try await client.advanceTodos(host: host, request: req)
            statusBannerMessage = "已投递 \(todos.count) 项待办至总控继续推进。"
            await loadDossier()
            return true
        } catch let err as APTRemoteError {
            if case .lsOffline(let msg, _) = err {
                self.lsOnline = false
                self.errorMessage = msg
            } else {
                self.errorMessage = err.localizedDescription
            }
            return false
        } catch {
            self.errorMessage = error.localizedDescription
            return false
        }
    }

    public static func composeAdvanceNote(command: LeadingSlashCommand, note: String) -> String {
        let trimmedNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefix = command.rawValue
        if prefix.isEmpty { return trimmedNote }
        if trimmedNote.isEmpty { return prefix }
        return "\(prefix) \(trimmedNote)"
    }

    @discardableResult
    private func performDossierMutation(
        action: TaskDossierActionKind,
        buildRequest: (String) -> TaskDossierActionRequest
    ) async -> Bool {
        guard isControlRole else {
            errorMessage = "当前设备为只读模式。"
            return false
        }
        isMutating = true
        errorMessage = nil
        statusBannerMessage = nil
        defer { isMutating = false }

        let baseSha = dossier?.contentSha256 ?? ""
        let req = buildRequest(baseSha)
        do {
            let res = try await client.performTaskDossierAction(host: host, request: req)
            if let updatedTask = res.task {
                self.task = updatedTask
            }
            if let updatedDossier = res.dossier {
                self.dossier = updatedDossier
            } else {
                await loadDossier()
            }
            return true
        } catch let err as APTRemoteError {
            switch err {
            case .dossierConflict(let currentSha, let latestDossier, let latestTask, let msg):
                if let latestTask {
                    self.task = latestTask
                }
                if let latestDossier {
                    self.dossier = latestDossier
                } else {
                    await loadDossier()
                }
                statusBannerMessage = "检测到档案版本冲突（\(currentSha?.prefix(8) ?? "latest")），已自动刷新为最新内容，请再次确认操作。"
                errorMessage = msg
            case .lsOffline(let msg, _):
                self.lsOnline = false
                errorMessage = msg
            default:
                errorMessage = err.localizedDescription
            }
            return false
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    private func applyDossierResponse(_ res: TaskDossierResponse) {
        self.lsOnline = res.lsOnline
        self.task = res.task
        self.dossier = res.dossier
        if let tl = res.timeline {
            self.timeline = tl
        } else if let threads = res.task.threads {
            self.timeline = threads
        }
    }
}

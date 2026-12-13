import SwiftUI

public struct TasksListView: View {
    @Environment(\.aptTheme) private var theme

    public enum StatusFilter: String, CaseIterable, Identifiable {
        case active = "进行中"
        case completed = "已完成"
        case all = "全部"
        public var id: String { rawValue }
    }

    public let store: MultiHostStore
    public let router: AppRouter

    @State private var selectedStatusFilter: StatusFilter = .active
    @State private var selectedHostFilter: UUID? = nil
    @State private var isNewTaskPresented = false
    @State private var quickAdvanceTarget: QuickAdvanceContext? = nil

    public init(store: MultiHostStore, router: AppRouter) {
        self.store = store
        self.router = router
    }

    private struct QuickAdvanceContext: Identifiable {
        var id: String { item.id }
        let item: AggregatedTaskItem
        let todoText: String
    }

    private var filteredTasks: [AggregatedTaskItem] {
        store.aggregatedTasks.filter { item in
            if let hostId = selectedHostFilter, item.hostId != hostId {
                return false
            }
            switch selectedStatusFilter {
            case .active:
                return item.task.status == .active || item.task.status == .blocked
            case .completed:
                return item.task.status == .completed
            case .all:
                return item.task.status != .archived
            }
        }
    }

    private var canCreateTask: Bool {
        store.hosts.contains { $0.role == .control }
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                headerControls

                if filteredTasks.isEmpty {
                    APTSectionCard(padding: 20) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("当前筛选下暂无任务")
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(theme.textPrimary)
                            Text("点击右上角「新建任务」即可在任一在线宿主机上建立任务档案（即使桌面端 LS 离线也支持创建）。")
                                .font(.system(size: 12.5))
                                .foregroundStyle(theme.textSecondary)
                        }
                    }
                } else {
                    ForEach(filteredTasks) { item in
                        TaskCardView(
                            item: item,
                            onOpenTask: {
                                store.selectScope(
                                    hostId: item.hostId,
                                    scopeKey: item.task.scopeKey,
                                    coordinatorId: item.task.coordinatorId
                                )
                                router.pushTaskDetail(
                                    hostId: item.hostId,
                                    scopeKey: item.task.scopeKey,
                                    coordinatorId: item.task.coordinatorId,
                                    taskId: item.task.taskKey
                                )
                            },
                            onAdvanceNextTodo: { todoText in
                                quickAdvanceTarget = QuickAdvanceContext(item: item, todoText: todoText)
                            },
                            onOpenCoordinator: {
                                store.selectScope(
                                    hostId: item.hostId,
                                    scopeKey: item.task.scopeKey,
                                    coordinatorId: item.task.coordinatorId
                                )
                                router.pushChatDetail(
                                    hostId: item.hostId,
                                    scopeKey: item.task.scopeKey,
                                    coordinatorId: item.task.coordinatorId,
                                    projectName: item.task.projectName
                                )
                            }
                        )
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 100)
        }
        .background(theme.canvas.ignoresSafeArea())
        .refreshable {
            await store.refreshAllHosts(reason: .manual)
        }
        .sheet(isPresented: $isNewTaskPresented) {
            NewTaskSheet(store: store)
        }
        .sheet(item: $quickAdvanceTarget) { ctx in
            if let host = store.hosts.first(where: { $0.id == ctx.item.hostId }) {
                AdvanceTodoSheet(
                    todoTitle: ctx.todoText,
                    lsOnline: ctx.item.lsOnline
                ) { command, note in
                    let msgNote = TaskDossierViewModel.composeAdvanceNote(command: command, note: note)
                    let dossierResp = try await store.client.fetchTaskDossier(
                        host: host,
                        scopeKey: ctx.item.task.scopeKey,
                        coordinatorId: ctx.item.task.coordinatorId,
                        taskId: ctx.item.task.taskKey
                    )
                    let unchecked = dossierResp.dossier.todos.filter { !$0.checked }
                    guard let targetTodo = unchecked.first(where: { $0.text == ctx.todoText }) ?? unchecked.first else {
                        throw APTRemoteError.serverError(
                            statusCode: 404,
                            code: "todo_not_found",
                            message: "未找到对应的未完成待办条目，请刷新后重试。",
                            envelope: nil
                        )
                    }
                    let req = TodoAdvanceRequest(
                        coordinatorId: ctx.item.task.coordinatorId,
                        workspaceKey: ctx.item.task.scopeKey,
                        taskId: ctx.item.task.taskKey,
                        todoIndices: [targetTodo.index],
                        todoLineHashes: targetTodo.lineHash.map { [$0] },
                        note: msgNote.isEmpty ? nil : msgNote
                    )
                    _ = try await store.client.advanceTodos(host: host, request: req)
                    await store.refreshSingleHost(host)
                }
            }
        }
    }

    private var headerControls: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Picker("任务状态", selection: $selectedStatusFilter) {
                    ForEach(StatusFilter.allCases) { st in
                        Text(st.rawValue).tag(st)
                    }
                }
                .pickerStyle(.segmented)

                if canCreateTask {
                    Button {
                        isNewTaskPresented = true
                    } label: {
                        Label("新建", systemImage: "plus")
                            .font(.system(size: 13, weight: .semibold))
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(Capsule().fill(theme.accentSolid))
                            .foregroundStyle(Color.white)
                    }
                    .buttonStyle(.plain)
                }
            }

            if store.hosts.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        hostFilterChip(title: "全部宿主机", hostId: nil)
                        ForEach(store.hosts) { host in
                            hostFilterChip(title: host.name, hostId: host.id)
                        }
                    }
                }
            }
        }
    }

    private func hostFilterChip(title: String, hostId: UUID?) -> some View {
        let isSelected = selectedHostFilter == hostId
        return Button {
            selectedHostFilter = hostId
        } label: {
            Text(title)
                .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                .foregroundStyle(isSelected ? theme.textPrimary : theme.textSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(isSelected ? theme.elevated : theme.card))
                .overlay(Capsule().strokeBorder(isSelected ? theme.strongBorder : theme.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }
}

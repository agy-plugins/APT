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
    @State private var selectedProjectScopeFilter: String? = nil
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
        store.displayedTasks.filter { item in
            if let scope = selectedProjectScopeFilter, item.task.scopeKey != scope {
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
        if store.showAllHostsSummary {
            return store.hosts.contains { $0.role == .control }
        }
        return store.activeHost?.role == .control
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if filteredTasks.isEmpty {
                    APTSectionCard(padding: 20) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("当前筛选下暂无任务")
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(theme.textPrimary)
                            Text(canCreateTask
                                 ? "点击右上角「+」即可在当前终端建立任务档案（即使桌面端 LS 离线也支持创建）。"
                                 : "当前终端为只读观战角色，可切换控制端宿主机后创建任务。")
                                .font(.system(size: 12.5))
                                .foregroundStyle(theme.textSecondary)
                        }
                    }
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(filteredTasks.enumerated()), id: \.element.id) { idx, item in
                            TaskCardView(
                                item: item,
                                showsHostBadge: store.showAllHostsSummary,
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
                                onOpenThread: { th in
                                    store.selectScope(
                                        hostId: item.hostId,
                                        scopeKey: item.task.scopeKey,
                                        coordinatorId: item.task.coordinatorId
                                    )
                                    router.pushThreadDetail(
                                        hostId: item.hostId,
                                        scopeKey: item.task.scopeKey,
                                        coordinatorId: item.task.coordinatorId,
                                        threadId: th.threadId,
                                        titleHint: th.title.isEmpty ? th.localId : th.title
                                    )
                                }
                            )

                            if idx < filteredTasks.count - 1 {
                                APTHairlineDivider()
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 16)
            .containerRelativeFrame(.horizontal, alignment: .topLeading)
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            pinnedHeaderControls
        }
        .background(theme.canvas.ignoresSafeArea())
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if canCreateTask {
                    Button {
                        isNewTaskPresented = true
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("新建任务")
                }

                Button {
                    router.presentPairSheet()
                } label: {
                    Image(systemName: "qrcode.viewfinder")
                }
                .accessibilityLabel("扫码配对")
            }
        }
        .refreshable {
            await store.refreshAllHosts(reason: .manual)
        }
        .onChange(of: store.activeHostId) { _, _ in
            selectedProjectScopeFilter = nil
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
                    guard let targetTodo = unchecked.first(where: { $0.text == ctx.todoText }) else {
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

    private var pinnedHeaderControls: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                APTHostProjectFilterBar(
                    store: store,
                    selectedProjectScopeFilter: $selectedProjectScopeFilter,
                    onTapHostSwitcher: {
                        router.isHostSwitcherPresented = true
                    }
                )

                Picker("任务状态", selection: $selectedStatusFilter) {
                    ForEach(StatusFilter.allCases) { st in
                        Text(st.rawValue).tag(st)
                    }
                }
                .pickerStyle(.segmented)
            }
            .padding(.horizontal, 16)
            .padding(.top, 4)
            .padding(.bottom, 10)

            APTHairlineDivider()
        }
        .background(theme.canvas.ignoresSafeArea(edges: .top))
    }
}

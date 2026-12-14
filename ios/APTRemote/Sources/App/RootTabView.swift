import SwiftUI

public struct RootTabView: View {
    @Environment(\.aptTheme) private var theme

    public let store: MultiHostStore
    public let router: AppRouter
    public let themeStore: APTThemeStore

    public init(store: MultiHostStore, router: AppRouter, themeStore: APTThemeStore) {
        self.store = store
        self.router = router
        self.themeStore = themeStore
    }

    private var activeHostSnapshot: HostRuntimeSnapshot? {
        store.activeHostSnapshot
    }

    private var activeHostDotColor: Color {
        guard let snap = activeHostSnapshot else { return theme.textMuted }
        switch snap.status {
        case .online: return theme.ok
        case .lsOffline, .rateLimited: return theme.warn
        case .syncing: return theme.accent
        case .unreachable, .unauthorized: return theme.danger
        }
    }

    public var body: some View {
        nativeTabContainer
            .tint(theme.accent)
            .sensoryFeedback(.selection, trigger: router.selectedDestination)
            .sheet(isPresented: Binding(
                get: { router.isHostSwitcherPresented },
                set: { router.isHostSwitcherPresented = $0 }
            ), onDismiss: {
                router.flushPendingPairAfterSwitcherDismiss()
            }) {
                HostSwitcherSheet(store: store, router: router, themeStore: themeStore)
            }
            .sheet(isPresented: Binding(
                get: { router.isPairHostPresented },
                set: { router.isPairHostPresented = $0 }
            )) {
                PairHostSheet(store: store, replacingHostId: router.pairReplacingHostId)
            }
            .sheet(isPresented: Binding(
                get: { router.isBoardInspectorPresented },
                set: { router.isBoardInspectorPresented = $0 }
            )) {
                BoardInspectorSheet(store: store, router: router, context: router.boardFocusContext)
            }
            .sheet(item: Binding(
                get: { router.dispatchSheetContext },
                set: { router.dispatchSheetContext = $0 }
            )) { ctx in
                if let host = store.hosts.first(where: { $0.id == ctx.hostId }) {
                    DispatchThreadSheet(
                        host: host,
                        context: ctx,
                        lsOnline: store.snapshotsByHostId[host.id]?.lsOnline ?? false,
                        store: store
                    )
                }
            }
            .sheet(item: Binding(
                get: { router.filesBrowserContext },
                set: { router.filesBrowserContext = $0 }
            )) { ctx in
                if let host = store.hosts.first(where: { $0.id == ctx.hostId }) {
                    HostFilesBrowserSheet(
                        host: host,
                        scopeKey: ctx.scopeKey,
                        projectName: ctx.projectName,
                        initialUri: ctx.initialUri,
                        store: store,
                        onSelectFile: { req in
                            router.filesBrowserContext = nil
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(160))
                                router.activeStreamingResource = req
                            }
                        }
                    )
                }
            }
            .sheet(item: Binding(
                get: { router.activeStreamingResource },
                set: { router.activeStreamingResource = $0 }
            )) { req in
                if let host = store.hosts.first(where: { $0.id == req.hostId }) {
                    HostFileStreamSheet(request: req, host: host, store: store) { threadRef in
                        router.activeStreamingResource = nil
                        router.openConversationOrThreadReference(
                            store: store,
                            hostId: host.id,
                            scopeKey: req.scopeKey,
                            coordinatorId: store.activeCoordinatorId ?? "",
                            reference: threadRef
                        )
                    }
                }
            }
            .sheet(item: Binding(
                get: { router.externalSafariURL.flatMap(IdentifiableURL.init(url:)) },
                set: { router.externalSafariURL = $0?.url }
            )) { wrapper in
                SafariSheetView(url: wrapper.url)
                    .ignoresSafeArea()
            }
    }

    @ViewBuilder
    private var nativeTabContainer: some View {
        if #available(iOS 18.0, *) {
            TabView(selection: Binding(
                get: { router.selectedDestination },
                set: { router.selectedDestination = $0 }
            )) {
                Tab(value: RootDestination.inbox) {
                    inboxStack
                } label: {
                    tabLabel(for: .inbox)
                }
                .badge(store.displayedPendingDecisionsCount)

                Tab(value: RootDestination.tasks) {
                    tasksStack
                } label: {
                    tabLabel(for: .tasks)
                }
                .badge(store.displayedActiveTasksCount)

                Tab(value: RootDestination.chat) {
                    chatStack
                } label: {
                    tabLabel(for: .chat)
                }

                Tab(value: RootDestination.board) {
                    boardStack
                } label: {
                    tabLabel(for: .board)
                }
            }
            .aptTabBarMinimizeOnScrollDown()
        } else {
            TabView(selection: Binding(
                get: { router.selectedDestination },
                set: { router.selectedDestination = $0 }
            )) {
                inboxStack
                    .tabItem { tabLabel(for: .inbox) }
                    .badge(store.displayedPendingDecisionsCount)
                    .tag(RootDestination.inbox)

                tasksStack
                    .tabItem { tabLabel(for: .tasks) }
                    .badge(store.displayedActiveTasksCount)
                    .tag(RootDestination.tasks)

                chatStack
                    .tabItem { tabLabel(for: .chat) }
                    .tag(RootDestination.chat)

                boardStack
                    .tabItem { tabLabel(for: .board) }
                    .tag(RootDestination.board)
            }
            .toolbarBackground(.ultraThinMaterial, for: .tabBar)
            .toolbarBackground(.visible, for: .tabBar)
        }
    }

    private func tabLabel(for dest: RootDestination) -> some View {
        let isSelected = router.selectedDestination == dest
        return Label {
            Text(dest.title)
        } icon: {
            Image(systemName: isSelected ? dest.activeSystemImage : dest.systemImage)
        }
    }

    private var inboxStack: some View {
        NavigationStack(path: Binding(
            get: { router.inboxPath },
            set: { router.inboxPath = $0 }
        )) {
            InboxView(store: store, router: router)
                .navigationTitle("收件箱")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { inboxAndBoardToolbar }
                .navigationDestination(for: AppPushRoute.self) { route in
                    pushDestinationView(for: route)
                }
        }
    }

    private var tasksStack: some View {
        NavigationStack(path: Binding(
            get: { router.tasksPath },
            set: { router.tasksPath = $0 }
        )) {
            TasksListView(store: store, router: router)
                .navigationTitle("任务")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        toolbarHostStatusButton
                    }
                }
                .navigationDestination(for: AppPushRoute.self) { route in
                    pushDestinationView(for: route)
                }
        }
    }

    private var chatStack: some View {
        NavigationStack(path: Binding(
            get: { router.chatPath },
            set: { router.chatPath = $0 }
        )) {
            rootCoordinatorChatView
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            router.isHostSwitcherPresented = true
                        } label: {
                            Image(systemName: "desktopcomputer")
                                .overlay(alignment: .bottomTrailing) {
                                    Circle()
                                        .fill(activeHostDotColor)
                                        .frame(width: 7, height: 7)
                                        .overlay(Circle().stroke(theme.canvas, lineWidth: 1))
                                        .offset(x: 3, y: 2)
                                }
                        }
                        .accessibilityLabel("切换宿主机终端")
                    }
                }
                .navigationDestination(for: AppPushRoute.self) { route in
                    pushDestinationView(for: route)
                }
        }
    }

    private var boardStack: some View {
        NavigationStack {
            BoardContainerView(store: store, router: router)
                .navigationTitle("APT 看板")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        toolbarHostStatusButton
                    }
                }
        }
    }

    @ViewBuilder
    private var rootCoordinatorChatView: some View {
        if let host = store.activeHost {
            let projects = store.snapshotsByHostId[host.id]?.projects ?? []
            let matched = projects.first { $0.scopeKey == store.activeScopeKey } ?? projects.first
            if let proj = matched, !proj.coordinatorId.isEmpty {
                CoordinatorChatView(
                    host: host,
                    scopeKey: proj.scopeKey,
                    coordinatorId: proj.coordinatorId,
                    projectName: proj.projectName,
                    store: store,
                    router: router
                )
                .id("\(host.id.uuidString)::\(proj.coordinatorId)")
            } else {
                VStack(spacing: 12) {
                    APTSectionCard(padding: 20) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("当前宿主机暂无已绑定的项目总控")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(theme.textPrimary)
                            Text("请在左上角宿主机切换器中选择包含已绑定项目的宿主机。")
                                .font(.system(size: 13))
                                .foregroundStyle(theme.textSecondary)
                        }
                    }
                    .padding(16)
                    Spacer()
                }
                .background(theme.canvas.ignoresSafeArea())
                .navigationTitle("总控")
                .navigationBarTitleDisplayMode(.inline)
            }
        } else {
            InboxView(store: store, router: router)
                .navigationTitle("总控")
                .navigationBarTitleDisplayMode(.inline)
        }
    }

    @ViewBuilder
    private func pushDestinationView(for route: AppPushRoute) -> some View {
        switch route {
        case .taskDetail(let hostId, let scopeKey, let coordinatorId, let taskId):
            if let host = store.hosts.first(where: { $0.id == hostId }) {
                TaskDetailDossierView(
                    host: host,
                    scopeKey: scopeKey,
                    coordinatorId: coordinatorId,
                    taskId: taskId,
                    store: store,
                    router: router
                )
                .toolbar(.hidden, for: .tabBar)
            } else {
                Text("宿主机已移除")
                    .foregroundStyle(theme.textSecondary)
            }
        case .chatDetail(let hostId, let scopeKey, let coordinatorId, let projectName):
            if let host = store.hosts.first(where: { $0.id == hostId }) {
                CoordinatorChatView(
                    host: host,
                    scopeKey: scopeKey,
                    coordinatorId: coordinatorId,
                    projectName: projectName,
                    store: store,
                    router: router
                )
                .toolbar(.hidden, for: .tabBar)
            } else {
                Text("宿主机已移除")
                    .foregroundStyle(theme.textSecondary)
            }
        case .threadDetail(let hostId, let scopeKey, let coordinatorId, let threadId, let titleHint):
            if let host = store.hosts.first(where: { $0.id == hostId }) {
                ThreadChatView(
                    host: host,
                    scopeKey: scopeKey,
                    coordinatorId: coordinatorId,
                    threadId: threadId,
                    titleHint: titleHint,
                    store: store,
                    router: router
                )
                .toolbar(.hidden, for: .tabBar)
            } else {
                Text("宿主机已移除")
                    .foregroundStyle(theme.textSecondary)
            }
        }
    }

    @ToolbarContentBuilder
    private var inboxAndBoardToolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            toolbarHostStatusButton
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
            if let host = store.activeHost,
               host.role == .control,
               let proj = (store.snapshotsByHostId[host.id]?.projects.first { $0.scopeKey == store.activeScopeKey }
                    ?? store.snapshotsByHostId[host.id]?.projects.first) {
                Button {
                    router.presentDispatchSheet(
                        context: DispatchSheetContext(
                            hostId: host.id,
                            scopeKey: proj.scopeKey,
                            coordinatorId: proj.coordinatorId,
                            projectName: proj.projectName
                        )
                    )
                } label: {
                    Image(systemName: "plus.circle")
                }
                .accessibilityLabel("派发线程")
            }

            Button {
                router.presentPairSheet()
            } label: {
                Image(systemName: "qrcode.viewfinder")
            }
            .accessibilityLabel("扫码配对")
        }
    }

    private var toolbarHostStatusText: String {
        if store.showAllHostsSummary {
            return "全部终端"
        }
        let hostName = activeHostSnapshot?.hostName ?? store.activeHost?.name ?? "选择宿主机"
        switch activeHostSnapshot?.status {
        case .online:
            return "\(hostName) 已连接"
        case .lsOffline:
            return "\(hostName) 离线"
        case .syncing:
            return "\(hostName) 同步中"
        case .unreachable, .unauthorized, .rateLimited:
            return "\(hostName) 异常"
        case nil:
            return hostName
        }
    }

    private var toolbarHostStatusButton: some View {
        Button {
            router.isHostSwitcherPresented = true
        } label: {
            HStack(spacing: 6) {
                LivePulseDot(
                    color: activeHostDotColor,
                    isAnimating: activeHostSnapshot?.status == .online,
                    size: 6
                )
                Text(toolbarHostStatusText)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)
                    .lineLimit(1)
                if !store.showAllHostsSummary, store.activeHost?.role == .readonly {
                    Text("只读")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(theme.elevated))
                }
            }
            .padding(.horizontal, 4)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("切换宿主机终端")
    }
}

private struct IdentifiableURL: Identifiable {
    var id: String { url.absoluteString }
    let url: URL

    init?(url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        self.url = url
    }
}

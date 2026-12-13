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
        guard let host = store.activeHost else { return nil }
        return store.snapshotsByHostId[host.id]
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
        ZStack(alignment: .bottom) {
            currentRootContent
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(theme.canvas.ignoresSafeArea())

            if router.isAtRoot {
                FloatingPillDock(
                    selection: Binding(
                        get: { router.selectedDestination },
                        set: { router.selectedDestination = $0 }
                    ),
                    pendingDecisionCount: store.totalPendingDecisionsCount,
                    activeTaskCount: store.totalActiveTasksCount,
                    isCoordinatorRunning: store.isAnyCoordinatorRunning
                )
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
            }
        }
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
            get: { router.externalSafariURL.map(IdentifiableURL.init(url:)) },
            set: { router.externalSafariURL = $0?.url }
        )) { wrapper in
            SafariSheetView(url: wrapper.url)
                .ignoresSafeArea()
        }
    }

    @ViewBuilder
    private var currentRootContent: some View {
        switch router.selectedDestination {
        case .inbox:
            NavigationStack(path: Binding(
                get: { router.inboxPath },
                set: { router.inboxPath = $0 }
            )) {
                InboxView(store: store, router: router)
                    .navigationTitle("收件箱")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { rootToolbarContent }
                    .navigationDestination(for: AppPushRoute.self) { route in
                        pushDestinationView(for: route)
                    }
            }
        case .tasks:
            NavigationStack(path: Binding(
                get: { router.tasksPath },
                set: { router.tasksPath = $0 }
            )) {
                TasksListView(store: store, router: router)
                    .navigationTitle("任务")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { rootToolbarContent }
                    .navigationDestination(for: AppPushRoute.self) { route in
                        pushDestinationView(for: route)
                    }
            }
        case .chat:
            NavigationStack {
                rootCoordinatorChatView
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            hostSwitcherPillButton
                        }
                    }
            }
        case .board:
            NavigationStack {
                BoardContainerView(store: store, router: router)
                    .padding(.bottom, 74)
                    .navigationTitle("APT 看板")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { rootToolbarContent }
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
                    router: router,
                    showsFloatingDockInset: true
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
                    router: router,
                    showsFloatingDockInset: false
                )
            } else {
                Text("宿主机已移除")
                    .foregroundStyle(theme.textSecondary)
            }
        }
    }

    @ToolbarContentBuilder
    private var rootToolbarContent: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            hostSwitcherPillButton
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
            if let host = store.activeHost,
               host.role == .control,
               let proj = (store.snapshotsByHostId[host.id]?.projects.first { $0.scopeKey == store.activeScopeKey }
                    ?? store.snapshotsByHostId[host.id]?.projects.first),
               router.selectedDestination != .board {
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

    private var hostSwitcherPillButton: some View {
        Button {
            router.isHostSwitcherPresented = true
        } label: {
            HStack(spacing: 6) {
                LivePulseDot(
                    color: activeHostDotColor,
                    isAnimating: activeHostSnapshot?.status == .online,
                    size: 6
                )
                Text(activeHostSnapshot?.hostName ?? store.activeHost?.name ?? "选择宿主机")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)
                    .lineLimit(1)
                if store.activeHost?.role == .readonly {
                    Text("只读")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(theme.elevated))
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(theme.textMuted)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Capsule().fill(theme.card))
            .overlay(Capsule().strokeBorder(theme.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }
}

private struct IdentifiableURL: Identifiable {
    var id: String { url.absoluteString }
    let url: URL
}

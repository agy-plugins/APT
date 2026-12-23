import SwiftUI

public struct InboxView: View {
    @Environment(\.aptTheme) private var theme

    public let store: MultiHostStore
    public let router: AppRouter

    @State private var selectedProjectScopeFilter: String? = nil
    @State private var showActiveProjectsSection = true
    @State private var showWorkingSection = true
    @State private var showSettledSection = false
    @State private var searchText = ""

    public init(store: MultiHostStore, router: AppRouter) {
        self.store = store
        self.router = router
    }

    private var activeHost: HostProfile? {
        store.activeHost
    }

    private var activeHostSnapshot: HostRuntimeSnapshot? {
        store.activeHostSnapshot
    }

    private var filteredDecisions: [AggregatedDecisionItem] {
        store.displayedDecisions.filter { item in
            if let scope = selectedProjectScopeFilter, item.decision.scopeKey != scope {
                return false
            }
            if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return item.decision.title.lowercased().contains(q)
                    || item.decision.projectName.lowercased().contains(q)
                    || item.decision.id.lowercased().contains(q)
            }
            return true
        }
    }

    private var filteredProjects: [AggregatedProjectItem] {
        store.displayedProjects.filter { item in
            if let scope = selectedProjectScopeFilter, item.project.scopeKey != scope {
                return false
            }
            if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return item.project.projectName.lowercased().contains(q)
                    || item.project.defaultBranch.lowercased().contains(q)
            }
            return true
        }
    }

    private var activeProjects: [AggregatedProjectItem] {
        filteredProjects.filter { item in
            let p = item.project
            return p.runningThreadCount > 0
                || p.waitingThreadCount > 0
                || p.activeThreadCount > 0
                || p.pendingDecisionCount > 0
                || p.coordinatorLive?.isRunning == true
                || p.coordinatorLive?.waitingForUserLocked == true
        }
    }

    private var settledProjects: [AggregatedProjectItem] {
        let activeIds = Set(activeProjects.map(\.id))
        return filteredProjects.filter { !activeIds.contains($0.id) }
    }

    private var workingThreads: [WorkingThreadItem] {
        let base: [WorkingThreadItem]
        if store.showAllHostsSummary {
            base = store.hosts.flatMap { host in
                (store.tasksByHostId[host.id] ?? []).flatMap { tk in
                    (tk.threads ?? []).filter { !$0.archived && ($0.runState == "RUN_STATE_RUNNING" || $0.runState == "RUN_STATE_WAITING_FOR_USER") }
                        .map {
                            WorkingThreadItem(
                                hostId: host.id,
                                hostName: host.name,
                                scopeKey: tk.scopeKey,
                                coordinatorId: tk.coordinatorId,
                                projectName: tk.projectName,
                                thread: $0
                            )
                        }
                }
            }
        } else {
            base = store.activeHostWorkingThreads
        }
        return base.filter { item in
            if let scope = selectedProjectScopeFilter, item.scopeKey != scope {
                return false
            }
            if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return item.thread.title.lowercased().contains(q) || item.thread.localId.lowercased().contains(q)
            }
            return true
        }
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if store.hosts.isEmpty {
                    emptyOnboardingView
                } else {
                    hostHealthAlerts

                    if !filteredDecisions.isEmpty {
                        sectionHeader(
                            title: "待拍板决策",
                            count: "\(filteredDecisions.count)",
                            color: theme.warn
                        )
                        ForEach(filteredDecisions) { item in
                            DecisionTriageCardView(item: item, store: store) {
                                store.selectScope(
                                    hostId: item.hostId,
                                    scopeKey: item.decision.scopeKey,
                                    coordinatorId: item.decision.coordinatorId
                                )
                                router.pushChatDetail(
                                    hostId: item.hostId,
                                    scopeKey: item.decision.scopeKey,
                                    coordinatorId: item.decision.coordinatorId,
                                    projectName: item.decision.projectName
                                )
                            }
                        }
                    }

                    collapsibleSectionHeader(
                        title: "活跃总控",
                        count: activeProjects.count,
                        isExpanded: showActiveProjectsSection
                    ) {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                            showActiveProjectsSection.toggle()
                        }
                    }

                    if showActiveProjectsSection {
                        if activeProjects.isEmpty {
                            Text("当前终端暂无活跃运行的总控项目，可在下方「Settled」中进入项目。")
                                .font(.system(size: 13))
                                .foregroundStyle(theme.textSecondary)
                                .padding(.vertical, 4)
                        } else {
                            editorialProjectsBlock(activeProjects)
                        }
                    }

                    if !workingThreads.isEmpty {
                        collapsibleSectionHeader(
                            title: "Working",
                            count: workingThreads.count,
                            isExpanded: showWorkingSection
                        ) {
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                showWorkingSection.toggle()
                            }
                        }

                        if showWorkingSection {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(workingThreads.enumerated()), id: \.element.id) { idx, item in
                                    Button {
                                        store.selectScope(
                                            hostId: item.hostId,
                                            scopeKey: item.scopeKey,
                                            coordinatorId: item.coordinatorId
                                        )
                                        router.pushThreadDetail(
                                            hostId: item.hostId,
                                            scopeKey: item.scopeKey,
                                            coordinatorId: item.coordinatorId,
                                            threadId: item.thread.threadId,
                                            titleHint: item.thread.title.isEmpty ? item.thread.localId : item.thread.title
                                        )
                                    } label: {
                                        workingThreadRow(item)
                                    }
                                    .buttonStyle(.plain)

                                    if idx < workingThreads.count - 1 {
                                        APTHairlineDivider(leadingInset: 42)
                                    }
                                }
                            }
                        }
                    }

                    if !settledProjects.isEmpty {
                        collapsibleSectionHeader(
                            title: "Settled",
                            count: settledProjects.count,
                            isExpanded: showSettledSection
                        ) {
                            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                                showSettledSection.toggle()
                            }
                        }

                        if showSettledSection {
                            editorialProjectsBlock(settledProjects)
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
            if !store.hosts.isEmpty {
                pinnedFilterBar
            }
        }
        .background(theme.canvas.ignoresSafeArea())
        .searchable(text: $searchText, prompt: "搜索当前终端决策、项目或线程")
        .refreshable {
            await store.refreshAllHosts(reason: .manual)
        }
        .onChange(of: store.activeHostId) { _, _ in
            selectedProjectScopeFilter = nil
        }
    }

    private var pinnedFilterBar: some View {
        VStack(alignment: .leading, spacing: 0) {
            APTHostProjectFilterBar(
                store: store,
                selectedProjectScopeFilter: $selectedProjectScopeFilter,
                onTapHostSwitcher: {
                    router.isHostSwitcherPresented = true
                }
            )
            .padding(.horizontal, 16)
            .padding(.top, 4)
            .padding(.bottom, 8)

            APTHairlineDivider()
        }
        .background(theme.canvas.ignoresSafeArea(edges: .top))
    }

    private func editorialProjectsBlock(_ items: [AggregatedProjectItem]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                Button {
                    store.selectScope(
                        hostId: item.hostId,
                        scopeKey: item.project.scopeKey,
                        coordinatorId: item.project.coordinatorId
                    )
                    router.pushChatDetail(
                        hostId: item.hostId,
                        scopeKey: item.project.scopeKey,
                        coordinatorId: item.project.coordinatorId,
                        projectName: item.project.projectName
                    )
                } label: {
                    ThreadInboxRowView(item: item, showsHostSubtitle: store.showAllHostsSummary)
                }
                .buttonStyle(.plain)

                if idx < items.count - 1 {
                    APTHairlineDivider(leadingInset: 42)
                }
            }
        }
    }

    private func workingThreadRow(_ item: WorkingThreadItem) -> some View {
        HStack(spacing: 12) {
            APTProjectMonogramBadge(title: item.projectName, size: 30)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(item.thread.localId)
                        .font(.system(size: 12, weight: .bold, design: .monospaced))
                        .foregroundStyle(theme.accent)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                    Text(item.thread.title)
                        .font(.system(size: 14.5, weight: .medium))
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Text("\(item.projectName) / \(item.thread.engine)")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.textMuted)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer(minLength: 6)

            APTStatusPill(
                item.thread.runState == "RUN_STATE_WAITING_FOR_USER" ? "待审批" : "运行中",
                tone: item.thread.runState == "RUN_STATE_WAITING_FOR_USER" ? .warn : .accent,
                isPulsing: item.thread.runState == "RUN_STATE_RUNNING"
            )
            .fixedSize(horizontal: true, vertical: false)
            .layoutPriority(2)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 4)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var hostHealthAlerts: some View {
        let alertHosts: [HostProfile] = store.showAllHostsSummary ? store.hosts : (activeHost.map { [$0] } ?? [])
        ForEach(alertHosts) { host in
            if let snap = store.snapshotsByHostId[host.id] {
                if snap.status == .unauthorized {
                    APTSectionCard(borderColor: theme.danger.opacity(0.45), background: theme.dangerSoft) {
                        HStack(alignment: .center, spacing: 10) {
                            Image(systemName: "key.slash.fill")
                                .foregroundStyle(theme.danger)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(snap.hostName) 授权已失效或过期")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(theme.textPrimary)
                                Text("其他已绑定宿主机不受影响。")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(theme.textSecondary)
                            }
                            Spacer()
                            Button("重新配对") {
                                router.presentPairSheet(replacingHostId: host.id)
                            }
                            .font(.system(size: 12.5, weight: .semibold))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 44)
                            .background(Capsule().fill(theme.accentSolid))
                            .foregroundStyle(theme.accentForeground)
                            .contentShape(Capsule())
                        }
                    }
                } else if snap.status == .lsOffline {
                    LSOfflineBanner(hostName: snap.hostName)
                } else if snap.status == .unreachable {
                    APTSectionCard(borderColor: theme.border) {
                        HStack(spacing: 10) {
                            Image(systemName: "wifi.exclamationmark")
                                .foregroundStyle(theme.warn)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(snap.hostName) 暂时不可达")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(theme.textPrimary)
                                Text("正在展示最近一次同步快照（\(snap.projects.count) 个项目）")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(theme.textSecondary)
                            }
                            Spacer()
                        }
                    }
                }
            }
        }
    }

    private var emptyOnboardingView: some View {
        APTSectionCard(padding: 20) {
            VStack(alignment: .leading, spacing: 12) {
                Image(systemName: "desktopcomputer.and.iphone")
                    .font(.system(size: 32, weight: .medium))
                    .foregroundStyle(theme.accent)

                Text("欢迎使用 APT Remote")
                    .font(.system(size: 18, weight: .bold))
                    .foregroundStyle(theme.textPrimary)

                Text("在一个原生 iOS 26 液态玻璃工作台掌控家用主力机、公司工作站与服务器上的 APT 总控对话、任务档案、实时串流与 Zero-Fork 看板。")
                    .font(.system(size: 13.5))
                    .foregroundStyle(theme.textSecondary)

                Button {
                    router.presentPairSheet()
                } label: {
                    HStack {
                        Image(systemName: "qrcode.viewfinder")
                        Text("扫码或输入 8 位短码配对宿主机")
                            .font(.system(size: 14, weight: .semibold))
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .padding(.vertical, 4)
                    .background(RoundedRectangle(cornerRadius: 12).fill(theme.accentSolid))
                    .foregroundStyle(theme.accentForeground)
                }
                .padding(.top, 4)
            }
        }
    }

    private func sectionHeader(title: String, count: String, color: Color) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(theme.textSecondary)
            Spacer()
            Text(count)
                .font(.system(size: 12, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(theme.textMuted)
        }
        .padding(.top, 4)
    }

    private func collapsibleSectionHeader(
        title: String,
        count: Int,
        isExpanded: Bool,
        onToggle: @escaping () -> Void
    ) -> some View {
        Button(action: onToggle) {
            HStack(spacing: 6) {
                Text(title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(theme.textSecondary)
                Spacer()
                Text("\(count)")
                    .font(.system(size: 12.5, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(theme.textMuted)
                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(theme.textMuted)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.top, 2)
    }
}

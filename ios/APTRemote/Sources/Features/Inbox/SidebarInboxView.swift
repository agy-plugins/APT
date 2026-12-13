import SwiftUI

public struct InboxView: View {
    @Environment(\.aptTheme) private var theme

    public let store: MultiHostStore
    public let router: AppRouter

    @State private var showSettledSection = false

    public init(store: MultiHostStore, router: AppRouter) {
        self.store = store
        self.router = router
    }

    private var activeProjects: [AggregatedProjectItem] {
        store.aggregatedProjects.filter { item in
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
        return store.aggregatedProjects.filter { !activeIds.contains($0.id) }
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if store.hosts.isEmpty {
                    emptyOnboardingView
                } else {
                    hostHealthAlerts

                    if !store.aggregatedDecisions.isEmpty {
                        sectionHeader(
                            title: "置顶待拍板决策",
                            badge: "\(store.aggregatedDecisions.count)",
                            systemImage: "bell.badge.fill",
                            color: theme.warn
                        )
                        ForEach(store.aggregatedDecisions) { item in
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

                    sectionHeader(
                        title: "活跃总控与工作流",
                        badge: "\(activeProjects.count)",
                        systemImage: "bolt.circle.fill",
                        color: theme.accent
                    )

                    if activeProjects.isEmpty {
                        APTSectionCard {
                            Text("当前各宿主机暂无运行中的工作线程，可在下方项目列表中进入总控或直接新建任务。")
                                .font(.system(size: 13))
                                .foregroundStyle(theme.textSecondary)
                        }
                    } else {
                        ForEach(activeProjects) { item in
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
                                ThreadInboxRowView(item: item)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    if !settledProjects.isEmpty {
                        DisclosureGroup(isExpanded: $showSettledSection) {
                            VStack(spacing: 10) {
                                ForEach(settledProjects) { item in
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
                                        ThreadInboxRowView(item: item)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.top, 8)
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "archivebox")
                                    .font(.system(size: 13))
                                Text("已归档 / 空闲项目 (\(settledProjects.count))")
                                    .font(.system(size: 13, weight: .semibold))
                            }
                            .foregroundStyle(theme.textSecondary)
                        }
                        .padding(.top, 4)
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
    }

    @ViewBuilder
    private var hostHealthAlerts: some View {
        ForEach(store.hosts) { host in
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
                            .font(.system(size: 12, weight: .semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Capsule().fill(theme.danger))
                            .foregroundStyle(Color.white)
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

                Text("在一个原生 iPhone 收件箱中同时掌控家用主力机、公司工作站与服务器上的 APT 总控对话、任务档案、待决策审批与 Zero-Fork 看板。")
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
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(RoundedRectangle(cornerRadius: 12).fill(theme.accentSolid))
                    .foregroundStyle(Color.white)
                }
                .padding(.top, 4)
            }
        }
    }

    private func sectionHeader(title: String, badge: String, systemImage: String, color: Color) -> some View {
        HStack(spacing: 6) {
            Image(systemName: systemImage)
                .font(.system(size: 13))
                .foregroundStyle(color)
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(theme.textSecondary)
            APTStatusPill(badge, tone: .neutral, isMonospaced: true)
            Spacer()
        }
        .padding(.top, 4)
    }
}

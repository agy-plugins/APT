import SwiftUI

@MainActor
public struct CoordinatorChatView: View {
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let scopeKey: String
    public let coordinatorId: String
    public let projectName: String
    public let store: MultiHostStore
    public let router: AppRouter
    public let showsFloatingDockInset: Bool

    @State private var viewModel: CoordinatorChatViewModel
    @State private var isWaitingDetailPresented = false

    public init(
        host: HostProfile,
        scopeKey: String,
        coordinatorId: String,
        projectName: String,
        store: MultiHostStore,
        router: AppRouter,
        showsFloatingDockInset: Bool = false
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectName = projectName
        self.store = store
        self.router = router
        self.showsFloatingDockInset = showsFloatingDockInset
        let initLs = store.snapshotsByHostId[host.id]?.lsOnline ?? true
        self._viewModel = State(
            initialValue: CoordinatorChatViewModel(
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                projectName: projectName,
                initialLsOnline: initLs,
                client: store.client,
                idempotencyManager: store.idempotencyManager
            )
        )
    }

    private var projectSummary: ProjectSummaryDTO? {
        store.snapshotsByHostId[host.id]?.projects.first { $0.scopeKey == scopeKey }
    }

    public var body: some View {
        VStack(spacing: 0) {
            CoordinatorStateBanner(
                hostName: host.name,
                lsOnline: viewModel.lsOnline,
                waitingForUserLocked: viewModel.waitingForUserLocked,
                isControlRole: viewModel.isControlRole,
                isCanceling: viewModel.isCanceling,
                onShowWaitingDetail: { isWaitingDetailPresented = true },
                onEmergencyCancel: {
                    Task { await viewModel.emergencyCancel() }
                }
            )
            .padding(.horizontal, 14)
            .padding(.top, 8)

            if let uncertain = viewModel.uncertainSendState {
                uncertainSendCard(uncertain)
                    .padding(.horizontal, 14)
                    .padding(.top, 8)
            }

            if let statusMsg = viewModel.statusMessage {
                APTSectionCard(padding: 10, borderColor: theme.accent.opacity(0.35), background: theme.accentSoft) {
                    Text(statusMsg)
                        .font(.system(size: 12))
                        .foregroundStyle(theme.textPrimary)
                }
                .padding(.horizontal, 14)
                .padding(.top, 8)
            }

            if let errMsg = viewModel.errorMessage {
                APTSectionCard(padding: 10, borderColor: theme.danger.opacity(0.4), background: theme.dangerSoft) {
                    Text(errMsg)
                        .font(.system(size: 12))
                        .foregroundStyle(theme.danger)
                }
                .padding(.horizontal, 14)
                .padding(.top, 8)
            }

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        if viewModel.items.isEmpty && !viewModel.isLoading {
                            APTSectionCard(padding: 16) {
                                Text("暂无总控对话记录，您可以在下方输入指令或派发隔离线程。")
                                    .font(.system(size: 13))
                                    .foregroundStyle(theme.textSecondary)
                            }
                        } else {
                            ForEach(viewModel.items) { item in
                                TranscriptRowView(item: item)
                                    .id(item.id)
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                }
                .onChange(of: viewModel.items.count) { _, _ in
                    if let lastId = viewModel.items.last?.id {
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo(lastId, anchor: .bottom)
                        }
                    }
                }
            }
            .refreshable {
                await viewModel.loadMessages(refresh: true)
            }

            TwoRowComposerView(
                text: $viewModel.composerText,
                selectedSlash: $viewModel.selectedSlashCommand,
                branchLabel: projectSummary?.defaultBranch ?? "",
                isControlRole: viewModel.isControlRole,
                lsOnline: viewModel.lsOnline,
                waitingForUserLocked: viewModel.waitingForUserLocked,
                isSending: viewModel.isSending,
                onSend: {
                    Task { await viewModel.sendDraft() }
                },
                onDispatchThread: {
                    router.presentDispatchSheet(
                        context: DispatchSheetContext(
                            hostId: host.id,
                            scopeKey: scopeKey,
                            coordinatorId: coordinatorId,
                            projectName: projectName
                        )
                    )
                }
            )
            .padding(.horizontal, 12)
            .padding(.top, 6)
            .padding(.bottom, showsFloatingDockInset ? 82 : 10)
        }
        .background(theme.canvas.ignoresSafeArea())
        .navigationTitle(projectName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if viewModel.liveState.isRunning && viewModel.isControlRole && viewModel.lsOnline {
                    Button {
                        Task { await viewModel.emergencyCancel() }
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .foregroundStyle(theme.danger)
                    }
                    .accessibilityLabel("停止总控")
                }

                Button {
                    router.openBoardInspector(
                        context: BoardFocusContext(
                            hostId: host.id,
                            scopeKey: scopeKey,
                            coordinatorId: coordinatorId,
                            workspacePath: projectSummary?.workspacePath ?? scopeKey,
                            projectName: projectName
                        )
                    )
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "rectangle.3.group")
                        Text("看板")
                            .font(.system(size: 13, weight: .medium))
                    }
                }
            }
        }
        .task(id: "\(host.id.uuidString)::\(coordinatorId)") {
            await viewModel.loadMessages(refresh: false)
        }
        .sheet(item: Binding(
            get: { viewModel.busyConfirmation },
            set: { if $0 == nil { viewModel.dismissBusyConfirmation() } }
        )) { busyState in
            CoordinatorBusyConfirmSheet(
                state: busyState,
                isSending: viewModel.isSending,
                onCancelAndSend: {
                    Task { await viewModel.confirmBusyCancelAndSend() }
                },
                onSendAnyway: {
                    Task { await viewModel.confirmBusySendAnyway() }
                },
                onDismiss: {
                    viewModel.dismissBusyConfirmation()
                }
            )
        }
        .sheet(isPresented: $isWaitingDetailPresented) {
            NavigationStack {
                List {
                    Section("实时状态") {
                        LabeledContent("RunState", value: viewModel.liveState.runState.isEmpty ? "RUN_STATE_WAITING_FOR_USER" : viewModel.liveState.runState)
                        if let stepTitle = viewModel.liveState.currentStepTitle, !stepTitle.isEmpty {
                            LabeledContent("当前步骤", value: stepTitle)
                        }
                        if let tool = viewModel.liveState.activeToolLabel, !tool.isEmpty {
                            LabeledContent("活跃工具", value: tool)
                        }
                        if !viewModel.activeActivity.isEmpty {
                            LabeledContent("活动提示", value: viewModel.activeActivity)
                        }
                    }
                    Section {
                        Text("此状态通常来自桌面端 IDE 中的文件写入审批、命令确认或用户提问；请在宿主机桌面端完成确认，或使用上方「紧急取消」。")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.textSecondary)
                    }
                }
                .navigationTitle("等待桌面端审批详情")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("关闭") { isWaitingDetailPresented = false }
                    }
                }
            }
            .presentationDetents([.medium])
        }
    }

    private func uncertainSendCard(_ state: UncertainSendState) -> some View {
        APTSectionCard(padding: 11, borderColor: theme.warn.opacity(0.45), background: theme.warnSoft) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "clock.badge.exclamationmark")
                        .foregroundStyle(theme.warn)
                    Text("送达状态未确认（\(state.errorMessage)）")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                }

                HStack(spacing: 8) {
                    Button {
                        Task { await viewModel.retryUncertainSendSafely() }
                    } label: {
                        Text("安全重试（复用请求 ID）")
                            .font(.system(size: 12, weight: .semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(RoundedRectangle(cornerRadius: 8).fill(theme.accentSolid))
                            .foregroundStyle(Color.white)
                    }
                    .buttonStyle(.plain)
                    .disabled(viewModel.isSending)

                    Button {
                        Task { await viewModel.loadMessages(refresh: true) }
                    } label: {
                        Text("刷新核对")
                            .font(.system(size: 12, weight: .semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(RoundedRectangle(cornerRadius: 8).fill(theme.elevated))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(theme.border, lineWidth: 1))
                            .foregroundStyle(theme.textPrimary)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

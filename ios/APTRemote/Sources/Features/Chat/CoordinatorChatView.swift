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

    @State private var viewModel: CoordinatorChatViewModel
    @State private var isWaitingDetailPresented = false

    public init(
        host: HostProfile,
        scopeKey: String,
        coordinatorId: String,
        projectName: String,
        store: MultiHostStore,
        router: AppRouter
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectName = projectName
        self.store = store
        self.router = router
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

    private var displayedSideThreads: [RemoteSideThreadDTO] {
        if !viewModel.sideThreads.isEmpty {
            return viewModel.sideThreads
        }
        // 回退：从当前项目已拉取任务的线程列表中抽取活跃/最新子线程
        let projectTasks = (store.tasksByHostId[host.id] ?? []).filter { $0.scopeKey == scopeKey }
        var seen = Set<String>()
        var list: [RemoteSideThreadDTO] = []
        for task in projectTasks {
            for th in task.threads ?? [] where !th.archived {
                guard !seen.contains(th.threadId) else { continue }
                seen.insert(th.threadId)
                list.append(
                    RemoteSideThreadDTO(
                        threadId: th.threadId,
                        localId: th.localId,
                        conversationId: th.conversationId,
                        title: th.title,
                        status: th.runState == "RUN_STATE_RUNNING" ? "running" : "idle",
                        engine: th.engine
                    )
                )
            }
        }
        return Array(list.prefix(10))
    }

    private var composerPlaceholder: String {
        if !viewModel.isControlRole {
            return "只读观战模式"
        }
        if viewModel.waitingForUserLocked {
            return "等待桌面审批中"
        }
        if !viewModel.lsOnline {
            return "桌面端离线 / 可派发线程"
        }
        return "Ask anything..."
    }

    private var headerSubtitleText: String {
        if !viewModel.isControlRole {
            return "\(host.name) / 只读观战"
        }
        if viewModel.waitingForUserLocked {
            return "\(host.name) / 等待桌面审批"
        }
        return "\(host.name) / \(viewModel.lsOnline ? "在线" : "桌面端离线")"
    }

    public var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if !viewModel.lsOnline || viewModel.waitingForUserLocked {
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
                    }

                    if let uncertain = viewModel.uncertainSendState {
                        uncertainSendCard(uncertain)
                    }

                    if viewModel.items.isEmpty && !viewModel.isLoading {
                        APTSectionCard(padding: 16) {
                            Text("暂无总控对话记录，您可以在下方输入指令、附加图片/文件或派发隔离线程。")
                                .font(.system(size: 13))
                                .foregroundStyle(theme.textSecondary)
                        }
                    } else {
                        ForEach(viewModel.items) { item in
                            TranscriptRowView(
                                item: item,
                                host: host,
                                scopeKey: scopeKey,
                                store: store,
                                onOpenFile: { uri, label, category in
                                    router.openStreamingResource(
                                        hostId: host.id,
                                        scopeKey: scopeKey,
                                        uri: uri,
                                        displayName: label,
                                        categoryHint: category
                                    )
                                },
                                onOpenThread: { ref in
                                    router.openConversationOrThreadReference(
                                        store: store,
                                        hostId: host.id,
                                        scopeKey: scopeKey,
                                        coordinatorId: coordinatorId,
                                        reference: ref
                                    )
                                },
                                onOpenWebURL: { url in
                                    router.openExternalWebURL(url)
                                }
                            )
                            .id(item.id)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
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
        .overlay(alignment: .top) {
            ChatFeedbackToastOverlay(banner: viewModel.transientBanner) { bannerId in
                viewModel.dismissTransientBanner(matching: bannerId)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            LiquidGlassComposerView(
                text: $viewModel.composerText,
                selectedSlash: $viewModel.selectedSlashCommand,
                attachments: $viewModel.draftAttachments,
                sideThreads: displayedSideThreads,
                placeholder: composerPlaceholder,
                isControlRole: viewModel.isControlRole,
                inputDisabled: viewModel.waitingForUserLocked || !viewModel.lsOnline,
                sendDisabledReason: viewModel.canComposeAndSend ? nil : composerPlaceholder,
                isSending: viewModel.isSending,
                showSlashCommands: true,
                onSend: {
                    Task { await viewModel.sendDraft() }
                },
                onSelectSideThread: { th in
                    router.pushThreadDetail(
                        hostId: host.id,
                        scopeKey: scopeKey,
                        coordinatorId: coordinatorId,
                        threadId: th.threadId,
                        titleHint: th.title.isEmpty ? th.localId : th.title
                    )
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
                },
                onAttachmentError: { msg in
                    viewModel.reportAttachmentError(msg)
                }
            )
            .padding(.horizontal, 12)
            .padding(.top, 8)
            .padding(.bottom, 8)
            .background(
                LinearGradient(
                    colors: [
                        theme.canvas.opacity(0.0),
                        theme.canvas.opacity(0.42),
                        theme.canvas.opacity(0.72)
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .ignoresSafeArea(edges: .bottom)
            )
        }
        .background(theme.canvas.ignoresSafeArea())
        .modifier(APTChatNavHeaderModifier(title: projectName, subtitle: headerSubtitleText))
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if (viewModel.liveState.isRunning || viewModel.isCanceling) && viewModel.isControlRole && viewModel.lsOnline {
                    Button {
                        Task { await viewModel.emergencyCancel() }
                    } label: {
                        Group {
                            if viewModel.isCanceling {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(theme.danger)
                            } else {
                                Image(systemName: "stop.circle.fill")
                                    .foregroundStyle(theme.danger)
                            }
                        }
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .disabled(viewModel.isCanceling)
                    .accessibilityLabel(viewModel.isCanceling ? "正在停止总控" : "停止总控")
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
                    Image(systemName: "rectangle.3.group")
                }
                .accessibilityLabel("查看 Zero-Fork 看板")

                Button {
                    router.openFilesBrowser(
                        hostId: host.id,
                        scopeKey: scopeKey,
                        projectName: projectName
                    )
                } label: {
                    Image(systemName: "folder")
                }
                .accessibilityLabel("工作区实时文件")
            }
        }
        .task(id: "\(host.id.uuidString)::\(coordinatorId)") {
            await viewModel.loadMessages(refresh: false)
        }
        .aptChatFeedbackHaptics(
            token: viewModel.cancelFeedbackToken,
            kind: viewModel.cancelFeedbackKind
        )
        .sheet(item: Binding(
            get: { viewModel.busyConfirmation },
            set: { if $0 == nil { viewModel.dismissBusyConfirmation() } }
        )) { busyState in
            CoordinatorBusyConfirmSheet(
                state: busyState,
                isSending: viewModel.isSending,
                errorMessage: viewModel.errorMessage,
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
                            .listRowBackground(theme.card)
                        if let stepTitle = viewModel.liveState.currentStepTitle, !stepTitle.isEmpty {
                            LabeledContent("当前步骤", value: stepTitle)
                                .listRowBackground(theme.card)
                        }
                        if let tool = viewModel.liveState.activeToolLabel, !tool.isEmpty {
                            LabeledContent("活跃工具", value: tool)
                                .listRowBackground(theme.card)
                        }
                        if !viewModel.activeActivity.isEmpty {
                            LabeledContent("活动提示", value: viewModel.activeActivity)
                                .listRowBackground(theme.card)
                        }
                    }
                    Section {
                        Text("此状态通常来自桌面端 IDE 中的文件写入审批、命令确认或用户提问；请在宿主机桌面端完成确认，或使用上方「紧急取消」。")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.textSecondary)
                            .listRowBackground(theme.card)
                    }
                }
                .aptThemedListSurface(theme)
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
                            .font(.system(size: 12.5, weight: .semibold))
                            .padding(.horizontal, 12)
                            .frame(minHeight: 44)
                            .background(RoundedRectangle(cornerRadius: 9).fill(theme.accentSolid))
                            .foregroundStyle(theme.accentForeground)
                    }
                    .buttonStyle(.plain)
                    .disabled(viewModel.isSending)

                    Button {
                        Task { await viewModel.loadMessages(refresh: true) }
                    } label: {
                        Text("刷新核对")
                            .font(.system(size: 12.5, weight: .semibold))
                            .padding(.horizontal, 12)
                            .frame(minHeight: 44)
                            .background(RoundedRectangle(cornerRadius: 9).fill(theme.elevated))
                            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(theme.border, lineWidth: 1))
                            .foregroundStyle(theme.textPrimary)
                            .contentShape(RoundedRectangle(cornerRadius: 9))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

private struct APTChatNavHeaderModifier: ViewModifier {
    @Environment(\.aptTheme) private var theme
    let title: String
    let subtitle: String

    @ViewBuilder
    func body(content: Content) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            content
                .navigationTitle(title)
                .navigationSubtitle(subtitle)
                .navigationBarTitleDisplayMode(.inline)
        } else {
            legacyHeader(content)
        }
        #else
        legacyHeader(content)
        #endif
    }

    private func legacyHeader(_ content: Content) -> some View {
        content
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 1) {
                        Text(title)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(1)
                        Text(subtitle)
                            .font(.system(size: 11))
                            .foregroundStyle(theme.textSecondary)
                            .lineLimit(1)
                    }
                }
            }
    }
}

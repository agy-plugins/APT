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
    @State private var scrollTracker = ChatScrollTracker()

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
        let storeRef = store
        let hostId = host.id
        self._viewModel = State(
            initialValue: CoordinatorChatViewModel(
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                projectName: projectName,
                initialLsOnline: initLs,
                client: store.client,
                idempotencyManager: store.idempotencyManager,
                onUnauthorized: { msg in
                    storeRef.markHostUnauthorized(hostId, message: msg)
                }
            )
        )
    }

    public var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    CoordinatorStateBannerHost(
                        viewModel: viewModel,
                        hostName: host.name,
                        onShowWaitingDetail: { isWaitingDetailPresented = true }
                    )

                    CoordinatorUncertainSendCardHost(viewModel: viewModel)

                    CoordinatorEmptyStateHostView(viewModel: viewModel)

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

                    CoordinatorOptimisticMessagesHostView(viewModel: viewModel)

                    CoordinatorLiveStatusHostView(viewModel: viewModel)

                    ChatBottomAnchorView(tracker: scrollTracker)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .modifier(ChatScrollGeometryTrackerModifier(tracker: scrollTracker, proxy: proxy))
            .background {
                CoordinatorScrollObserverHost(
                    viewModel: viewModel,
                    tracker: scrollTracker,
                    proxy: proxy
                )
            }
            .overlay(alignment: .bottom) {
                NewMessagesScrollPillHost(tracker: scrollTracker, proxy: proxy)
            }
        }
        .refreshable {
            await viewModel.loadMessages(refresh: true)
        }
        .overlay(alignment: .top) {
            CoordinatorToastHostView(viewModel: viewModel)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            CoordinatorComposerHostView(
                viewModel: viewModel,
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                projectName: projectName,
                store: store,
                router: router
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
        .modifier(APTChatNavHeaderModifier(title: projectName, hostName: host.name, viewModel: viewModel))
        .modifier(
            CoordinatorToolbarModifier(
                viewModel: viewModel,
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                projectName: projectName,
                store: store,
                router: router
            )
        )
        .background {
            CoordinatorPollingHostView(
                hostId: host.id,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                store: store,
                router: router,
                viewModel: viewModel
            )
        }
        .modifier(CoordinatorBusySheetModifier(viewModel: viewModel))
        .modifier(
            CoordinatorWaitingDetailSheetModifier(
                viewModel: viewModel,
                isPresented: $isWaitingDetailPresented
            )
        )
    }
}

@MainActor
private struct CoordinatorUncertainSendCardHost: View {
    @Environment(\.aptTheme) private var theme
    let viewModel: CoordinatorChatViewModel

    var body: some View {
        if let state = viewModel.uncertainSendState {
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
                            guard !viewModel.isSending else { return }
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
                        .allowsHitTesting(!viewModel.isSending)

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
}

@MainActor
private struct CoordinatorWaitingDetailSheetModifier: ViewModifier {
    @Environment(\.aptTheme) private var theme
    let viewModel: CoordinatorChatViewModel
    @Binding var isPresented: Bool

    func body(content: Content) -> some View {
        content.sheet(isPresented: $isPresented) {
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
                        Button("关闭") { isPresented = false }
                    }
                }
            }
            .presentationDetents([.medium])
        }
    }
}

/// 隔离订阅 `transientBanner` / `busyConfirmation` / `cancelFeedbackToken`，避免浮层与触觉状态刷新 80 条消息列表
@MainActor
private struct CoordinatorToastHostView: View {
    let viewModel: CoordinatorChatViewModel

    var body: some View {
        ChatFeedbackToastOverlay(
            banner: viewModel.busyConfirmation == nil ? viewModel.transientBanner : nil
        ) { bannerId in
            viewModel.dismissTransientBanner(matching: bannerId)
        }
        .aptChatFeedbackHaptics(
            token: viewModel.cancelFeedbackToken,
            kind: viewModel.cancelFeedbackKind
        )
    }
}

@MainActor
private struct CoordinatorStateBannerHost: View {
    let viewModel: CoordinatorChatViewModel
    let hostName: String
    let onShowWaitingDetail: () -> Void

    var body: some View {
        if !viewModel.lsOnline || viewModel.waitingForUserLocked {
            CoordinatorStateBanner(
                hostName: hostName,
                lsOnline: viewModel.lsOnline,
                waitingForUserLocked: viewModel.waitingForUserLocked,
                isControlRole: viewModel.isControlRole,
                isCanceling: viewModel.isCanceling,
                onShowWaitingDetail: onShowWaitingDetail,
                onEmergencyCancel: {
                    Task { await viewModel.emergencyCancel() }
                }
            )
        }
    }
}

@MainActor
private struct CoordinatorComposerHostView: View {
    @Bindable var viewModel: CoordinatorChatViewModel
    let host: HostProfile
    let scopeKey: String
    let coordinatorId: String
    let projectName: String
    let store: MultiHostStore
    let router: AppRouter

    private var displayedSideThreads: [RemoteSideThreadDTO] {
        if !viewModel.sideThreads.isEmpty {
            return viewModel.sideThreads
        }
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

    var body: some View {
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
    }
}

@MainActor
private struct CoordinatorToolbarModifier: ViewModifier {
    @Environment(\.aptTheme) private var theme
    let viewModel: CoordinatorChatViewModel
    let host: HostProfile
    let scopeKey: String
    let coordinatorId: String
    let projectName: String
    let store: MultiHostStore
    let router: AppRouter

    func body(content: Content) -> some View {
        content.toolbar {
            if (viewModel.liveState.isRunning || viewModel.isCanceling) && viewModel.isControlRole && viewModel.lsOnline {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        guard !viewModel.isCanceling else { return }
                        Task { await viewModel.emergencyCancel() }
                    } label: {
                        ZStack {
                            if viewModel.isCanceling {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(theme.danger)
                            } else {
                                Image(systemName: "stop.circle.fill")
                                    .font(.system(size: 17, weight: .semibold))
                                    .foregroundStyle(theme.danger)
                            }
                        }
                        .frame(width: 20, height: 20)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .allowsHitTesting(!viewModel.isCanceling)
                    .accessibilityLabel(viewModel.isCanceling ? "正在停止总控" : "停止总控")
                }
            }

            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    let resolvedWorkspacePath = store.snapshotsByHostId[host.id]?
                        .projects.first { $0.scopeKey == scopeKey }?
                        .workspacePath ?? scopeKey
                    router.openBoardInspector(
                        context: BoardFocusContext(
                            hostId: host.id,
                            scopeKey: scopeKey,
                            coordinatorId: coordinatorId,
                            workspacePath: resolvedWorkspacePath,
                            projectName: projectName
                        )
                    )
                } label: {
                    Image(systemName: "rectangle.3.group")
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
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
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("工作区实时文件")
            }
        }
    }
}

@MainActor
private struct CoordinatorBusySheetModifier: ViewModifier {
    let viewModel: CoordinatorChatViewModel

    func body(content: Content) -> some View {
        content.sheet(item: Binding(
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
    }
}

@MainActor
private struct APTChatNavHeaderModifier: ViewModifier {
    @Environment(\.aptTheme) private var theme
    let title: String
    let hostName: String
    let viewModel: CoordinatorChatViewModel

    private var subtitle: String {
        if !viewModel.isControlRole {
            return "\(hostName) / 只读观战"
        }
        if viewModel.waitingForUserLocked {
            return "\(hostName) / 等待桌面审批"
        }
        return "\(hostName) / \(viewModel.lsOnline ? "在线" : "桌面端离线")"
    }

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

@MainActor
private struct CoordinatorPollingHostView: View {
    @Environment(\.scenePhase) private var scenePhase
    let hostId: UUID
    let scopeKey: String
    let coordinatorId: String
    let store: MultiHostStore
    let router: AppRouter
    let viewModel: CoordinatorChatViewModel

    private var isPollingActive: Bool {
        router.isSceneActive && scenePhase == .active && !store.unauthorizedHostIds.contains(hostId)
    }

    var body: some View {
        let routerRef = router
        let storeRef = store
        let targetHostId = hostId
        Color.clear
            .frame(width: 0, height: 0)
            .task(id: "\(hostId.uuidString)::\(scopeKey)::\(coordinatorId)::\(isPollingActive)") {
                guard isPollingActive else { return }
                await viewModel.runForegroundPollingLoop(
                    isSceneActive: { routerRef.isSceneActive },
                    isHostUnauthorized: { storeRef.unauthorizedHostIds.contains(targetHostId) }
                )
            }
    }
}

@MainActor
private struct CoordinatorScrollObserverHost: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let viewModel: CoordinatorChatViewModel
    let tracker: ChatScrollTracker
    let proxy: ScrollViewProxy

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .onChange(of: viewModel.tailScrollSignature) { _, _ in
                tracker.handleTailSignatureChange(
                    hasContent: !viewModel.items.isEmpty || !viewModel.optimisticMessages.isEmpty,
                    proxy: proxy,
                    reduceMotion: reduceMotion
                )
            }
            .onChange(of: viewModel.forceScrollToBottomToken) { _, _ in
                tracker.forceScrollToBottom(proxy: proxy, reduceMotion: reduceMotion, animated: true)
            }
            .onChange(of: viewModel.incomingContentNoticeToken) { _, _ in
                tracker.handleIncomingContentNotice()
            }
    }
}

@MainActor
private struct CoordinatorEmptyStateHostView: View {
    @Environment(\.aptTheme) private var theme
    let viewModel: CoordinatorChatViewModel

    var body: some View {
        if viewModel.items.isEmpty && !viewModel.isLoading && viewModel.optimisticMessages.isEmpty {
            APTSectionCard(padding: 16) {
                Text("暂无总控对话记录，您可以在下方输入指令、附加图片/文件或派发隔离线程。")
                    .font(.system(size: 13))
                    .foregroundStyle(theme.textSecondary)
            }
        }
    }
}

@MainActor
private struct CoordinatorOptimisticMessagesHostView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let viewModel: CoordinatorChatViewModel

    var body: some View {
        Group {
            ForEach(viewModel.optimisticMessages) { opt in
                OptimisticUserBubbleRow(message: opt)
                    .id("opt-\(opt.id)")
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .animation(
            reduceMotion ? .easeOut(duration: 0.15) : .easeOut(duration: 0.2),
            value: viewModel.optimisticMessages
        )
    }
}

@MainActor
private struct CoordinatorLiveStatusHostView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let viewModel: CoordinatorChatViewModel

    var body: some View {
        Group {
            if viewModel.isLiveThinkingActive {
                LiveThinkingStatusCard(
                    roleLabel: "总控",
                    liveState: viewModel.liveState,
                    activeActivity: viewModel.activeActivity,
                    optimisticMessages: viewModel.optimisticMessages,
                    startedAt: viewModel.activityStartedAt ?? Date()
                )
                .transition(
                    reduceMotion
                        ? .opacity
                        : .opacity.combined(with: .scale(scale: 0.98, anchor: .bottom))
                )
            }
        }
        .animation(
            reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.26, dampingFraction: 0.88),
            value: viewModel.isLiveThinkingActive
        )
    }
}

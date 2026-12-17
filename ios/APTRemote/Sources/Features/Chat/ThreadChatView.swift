import SwiftUI

@MainActor
public struct ThreadChatView: View {
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let scopeKey: String
    public let coordinatorId: String
    public let threadId: String
    public let titleHint: String
    public let store: MultiHostStore
    public let router: AppRouter

    @State private var viewModel: ThreadChatViewModel
    @State private var scrollTracker = ChatScrollTracker()

    public init(
        host: HostProfile,
        scopeKey: String,
        coordinatorId: String,
        threadId: String,
        titleHint: String,
        store: MultiHostStore,
        router: AppRouter
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.threadId = threadId
        self.titleHint = titleHint
        self.store = store
        self.router = router
        let initLs = store.snapshotsByHostId[host.id]?.lsOnline ?? true
        let storeRef = store
        let hostId = host.id
        self._viewModel = State(
            initialValue: ThreadChatViewModel(
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                threadId: threadId,
                titleHint: titleHint,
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
                    ThreadEmptyStateHostView(viewModel: viewModel, hostName: host.name)

                    ForEach(viewModel.messages) { item in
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

                    ThreadOptimisticMessagesHostView(viewModel: viewModel)

                    ThreadLiveStatusHostView(viewModel: viewModel)

                    ChatBottomAnchorView(tracker: scrollTracker)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .modifier(ChatScrollGeometryTrackerModifier(tracker: scrollTracker, proxy: proxy))
            .background {
                ThreadScrollObserverHost(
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
            await viewModel.loadMessages(forceFull: true)
        }
        .overlay(alignment: .top) {
            ThreadToastHostView(viewModel: viewModel)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ThreadComposerHostView(viewModel: viewModel)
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
        .modifier(APTThreadNavHeaderModifier(hostName: host.name, viewModel: viewModel))
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    router.openFilesBrowser(
                        hostId: host.id,
                        scopeKey: scopeKey,
                        projectName: viewModel.localId
                    )
                } label: {
                    Image(systemName: "folder")
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("工作区文件")

                Button {
                    Task { await viewModel.loadMessages(forceFull: true) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("刷新子线程")
            }
        }
        .background {
            ThreadPollingHostView(
                hostId: host.id,
                scopeKey: scopeKey,
                threadId: threadId,
                store: store,
                router: router,
                viewModel: viewModel
            )
        }
    }
}

/// 隔离订阅 `transientBanner` / `cancelFeedbackToken`，避免 Toast 动画与轮询重绘全列表
@MainActor
private struct ThreadToastHostView: View {
    let viewModel: ThreadChatViewModel

    var body: some View {
        ChatFeedbackToastOverlay(banner: viewModel.transientBanner) { bannerId in
            viewModel.dismissTransientBanner(matching: bannerId)
        }
        .aptChatFeedbackHaptics(
            token: viewModel.cancelFeedbackToken,
            kind: viewModel.cancelFeedbackKind
        )
    }
}

@MainActor
private struct ThreadComposerHostView: View {
    @Bindable var viewModel: ThreadChatViewModel

    private var placeholderText: String {
        if !viewModel.isControlRole {
            return "只读观战模式"
        }
        if viewModel.isUnsupportedLegacyHost {
            return "升级桌面端后可回复"
        }
        if viewModel.waitingForUserLocked {
            return "等待桌面端审批中"
        }
        if viewModel.requiresLsForSend && !viewModel.lsOnline {
            return "桌面端 Antigravity 离线"
        }
        return "Ask anything..."
    }

    var body: some View {
        LiquidGlassComposerView(
            text: $viewModel.composerText,
            selectedSlash: $viewModel.selectedSlashCommand,
            attachments: $viewModel.draftAttachments,
            sideThreads: [],
            placeholder: placeholderText,
            isControlRole: viewModel.isControlRole,
            inputDisabled: viewModel.inputDisabled,
            sendDisabledReason: viewModel.inputDisabled ? placeholderText : nil,
            isSending: viewModel.isSending,
            showSlashCommands: false,
            onSend: {
                Task { await viewModel.sendDraft() }
            },
            onDispatchThread: nil,
            onAttachmentError: { msg in
                viewModel.reportAttachmentError(msg)
            }
        )
    }
}

@MainActor
private struct APTThreadNavHeaderModifier: ViewModifier {
    @Environment(\.aptTheme) private var theme
    let hostName: String
    let viewModel: ThreadChatViewModel

    private var title: String {
        viewModel.title
    }

    private var subtitle: String {
        let stateLabel = viewModel.isLiveRunning ? "运行中" : hostName
        let engineLabel = viewModel.engine.isEmpty ? "" : " / \(viewModel.engine)"
        return "\(viewModel.localId)\(engineLabel) / \(stateLabel)"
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
private struct ThreadPollingHostView: View {
    @Environment(\.scenePhase) private var scenePhase
    let hostId: UUID
    let scopeKey: String
    let threadId: String
    let store: MultiHostStore
    let router: AppRouter
    let viewModel: ThreadChatViewModel

    private var isPollingActive: Bool {
        router.isSceneActive && scenePhase == .active && !store.unauthorizedHostIds.contains(hostId)
    }

    var body: some View {
        let routerRef = router
        let storeRef = store
        let targetHostId = hostId
        Color.clear
            .frame(width: 0, height: 0)
            .task(id: "\(hostId.uuidString)::\(scopeKey)::\(threadId)::\(isPollingActive)") {
                guard isPollingActive else { return }
                await viewModel.runForegroundPollingLoop(
                    isSceneActive: { routerRef.isSceneActive },
                    isHostUnauthorized: { storeRef.unauthorizedHostIds.contains(targetHostId) }
                )
            }
    }
}

@MainActor
private struct ThreadScrollObserverHost: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let viewModel: ThreadChatViewModel
    let tracker: ChatScrollTracker
    let proxy: ScrollViewProxy

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .onChange(of: viewModel.tailScrollSignature) { _, _ in
                tracker.handleTailSignatureChange(
                    hasContent: !viewModel.messages.isEmpty || !viewModel.optimisticMessages.isEmpty,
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
private struct ThreadEmptyStateHostView: View {
    @Environment(\.aptTheme) private var theme
    let viewModel: ThreadChatViewModel
    let hostName: String

    var body: some View {
        if viewModel.messages.isEmpty && viewModel.optimisticMessages.isEmpty {
            if viewModel.isLoading {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("正在从 \(hostName) 实时拉取子线程转录…")
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary)
                }
                .padding(.vertical, 20)
            } else {
                APTSectionCard(padding: 16) {
                    Text("暂无子线程对话记录。")
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary)
                }
            }
        }
    }
}

@MainActor
private struct ThreadOptimisticMessagesHostView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let viewModel: ThreadChatViewModel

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
private struct ThreadLiveStatusHostView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let viewModel: ThreadChatViewModel

    var body: some View {
        Group {
            if viewModel.isLiveThinkingActive {
                LiveThinkingStatusCard(
                    roleLabel: "线程",
                    liveState: viewModel.liveState,
                    activeActivity: "",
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

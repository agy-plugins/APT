import SwiftUI

@MainActor
public struct ThreadChatView: View {
    @Environment(\.aptTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase

    public let host: HostProfile
    public let scopeKey: String
    public let coordinatorId: String
    public let threadId: String
    public let titleHint: String
    public let store: MultiHostStore
    public let router: AppRouter

    @State private var viewModel: ThreadChatViewModel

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

    private var threadSubtitleText: String {
        let stateLabel = viewModel.liveState.isRunning ? "运行中" : host.name
        let engineLabel = viewModel.engine.isEmpty ? "" : " / \(viewModel.engine)"
        return "\(viewModel.localId)\(engineLabel) / \(stateLabel)"
    }

    private var isPollingActive: Bool {
        router.isSceneActive && scenePhase == .active
    }

    public var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if viewModel.messages.isEmpty && viewModel.isLoading {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("正在从 \(host.name) 实时拉取子线程转录…")
                                .font(.system(size: 13))
                                .foregroundStyle(theme.textSecondary)
                        }
                        .padding(.vertical, 20)
                    } else if viewModel.messages.isEmpty {
                        APTSectionCard(padding: 16) {
                            Text("暂无子线程对话记录。")
                                .font(.system(size: 13))
                                .foregroundStyle(theme.textSecondary)
                        }
                    } else {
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
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: viewModel.messages.count) { _, _ in
                if let lastId = viewModel.messages.last?.id {
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo(lastId, anchor: .bottom)
                    }
                }
            }
        }
        .refreshable {
            await viewModel.loadMessages()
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
        .modifier(APTThreadNavHeaderModifier(title: viewModel.title, subtitle: threadSubtitleText))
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
                    Task { await viewModel.loadMessages() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("刷新子线程")
            }
        }
        .task(id: "\(host.id.uuidString)::\(threadId)::\(isPollingActive)") {
            guard isPollingActive, !store.unauthorizedHostIds.contains(host.id) else { return }
            await viewModel.loadMessages()
            while !Task.isCancelled {
                if viewModel.isUnsupportedLegacyHost || store.unauthorizedHostIds.contains(host.id) {
                    break
                }
                let intervalSec = viewModel.pollingBackoffIntervalSeconds
                try? await Task.sleep(for: .seconds(intervalSec))
                if Task.isCancelled
                    || viewModel.isUnsupportedLegacyHost
                    || store.unauthorizedHostIds.contains(host.id)
                    || !router.isSceneActive
                    || scenePhase != .active {
                    break
                }
                await viewModel.loadMessages(silent: true)
            }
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

private struct APTThreadNavHeaderModifier: ViewModifier {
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

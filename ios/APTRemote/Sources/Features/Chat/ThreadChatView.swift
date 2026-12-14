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
        self._viewModel = State(
            initialValue: ThreadChatViewModel(
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                threadId: threadId,
                titleHint: titleHint,
                initialLsOnline: initLs,
                client: store.client,
                idempotencyManager: store.idempotencyManager
            )
        )
    }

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

    private var threadSubtitleText: String {
        let stateLabel = viewModel.liveState.isRunning ? "运行中" : host.name
        let engineLabel = viewModel.engine.isEmpty ? "" : " / \(viewModel.engine)"
        return "\(viewModel.localId)\(engineLabel) / \(stateLabel)"
    }

    public var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if let errMsg = viewModel.errorMessage {
                        APTSectionCard(padding: 10, borderColor: theme.warn.opacity(0.45), background: theme.warnSoft) {
                            Text(errMsg)
                                .font(.system(size: 12.5))
                                .foregroundStyle(theme.textPrimary)
                        }
                    }

                    if let statusMsg = viewModel.statusMessage {
                        APTSectionCard(padding: 10, borderColor: theme.accent.opacity(0.35), background: theme.accentSoft) {
                            Text(statusMsg)
                                .font(.system(size: 12))
                                .foregroundStyle(theme.textPrimary)
                        }
                    }

                    if viewModel.isLoading && viewModel.messages.isEmpty {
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
        .safeAreaInset(edge: .bottom, spacing: 0) {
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
            .padding(.horizontal, 12)
            .padding(.top, 8)
            .padding(.bottom, 8)
            .background(
                LinearGradient(
                    colors: [
                        theme.canvas.opacity(0.0),
                        theme.canvas.opacity(0.55),
                        theme.canvas.opacity(0.84)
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
                }
                .accessibilityLabel("工作区文件")

                Button {
                    Task { await viewModel.loadMessages() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .accessibilityLabel("刷新子线程")
            }
        }
        .task(id: "\(host.id.uuidString)::\(threadId)") {
            await viewModel.loadMessages()
            while !Task.isCancelled {
                let isLive = viewModel.liveState.isRunning || viewModel.status.lowercased() == "running"
                let intervalSec: Double = isLive ? 4.0 : 12.0
                try? await Task.sleep(for: .seconds(intervalSec))
                if Task.isCancelled || viewModel.isUnsupportedLegacyHost {
                    break
                }
                await viewModel.loadMessages(silent: true)
            }
        }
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

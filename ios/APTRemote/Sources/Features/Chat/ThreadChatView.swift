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
            return "只读观战模式：仅支持查看子线程实时转录"
        }
        if viewModel.isUnsupportedLegacyHost {
            return "宿主机桌面插件升级后解锁子线程直接回复"
        }
        if viewModel.waitingForUserLocked {
            return "子线程正在等待桌面端人工审批"
        }
        if viewModel.requiresLsForSend && !viewModel.lsOnline {
            return "桌面端 Antigravity 离线"
        }
        return "向 \(viewModel.localId) 追加指令或附件..."
    }

    public var body: some View {
        VStack(spacing: 0) {
            threadStatusStrip

            if let errMsg = viewModel.errorMessage {
                APTSectionCard(padding: 10, borderColor: theme.warn.opacity(0.45), background: theme.warnSoft) {
                    Text(errMsg)
                        .font(.system(size: 12.5))
                        .foregroundStyle(theme.textPrimary)
                }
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

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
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
                                        router.externalSafariURL = url
                                    }
                                )
                                .id(item.id)
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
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
            .padding(.top, 6)
            .padding(.bottom, 8)
        }
        .background(theme.canvas.ignoresSafeArea())
        .navigationTitle(viewModel.title)
        .navigationBarTitleDisplayMode(.inline)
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

    private var threadStatusStrip: some View {
        HStack(spacing: 6) {
            APTStatusPill(
                viewModel.localId,
                tone: .accent,
                isPulsing: viewModel.liveState.isRunning,
                isMonospaced: true
            )
            APTStatusPill(viewModel.engine, tone: .neutral, isMonospaced: true)
            APTStatusPill(host.name, tone: .neutral)
            Spacer()
            if !viewModel.status.isEmpty {
                APTStatusPill(
                    viewModel.liveState.isRunning ? "运行中" : viewModel.status,
                    tone: viewModel.liveState.isRunning ? .ok : .neutral
                )
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(theme.shell.opacity(0.6))
        .overlay(alignment: .bottom) {
            Divider().background(theme.border)
        }
    }
}

import SafariServices
import SwiftUI

public struct SafariSheetView: UIViewControllerRepresentable {
    public let url: URL

    public init(url: URL) {
        self.url = url
    }

    public func makeUIViewController(context: Context) -> SFSafariViewController {
        SFSafariViewController(url: url)
    }

    public func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}

public struct BoardContainerView: View {
    @Environment(\.aptTheme) private var theme

    public let store: MultiHostStore
    public let router: AppRouter
    public let overrideContext: BoardFocusContext?
    public let isInspectorMode: Bool

    @State private var isReady = false
    @State private var reloadNonce = 0
    @State private var copiedFileNotice: String?
    @State private var loadErrorMessage: String?
    @State private var inspectorStreamingResource: StreamingResourceRequest?
    @State private var inspectorFilesContext: HostFilesBrowserContext?

    public init(
        store: MultiHostStore,
        router: AppRouter,
        overrideContext: BoardFocusContext? = nil,
        isInspectorMode: Bool = false
    ) {
        self.store = store
        self.router = router
        self.overrideContext = overrideContext
        self.isInspectorMode = isInspectorMode
    }

    private var activeHost: HostProfile? {
        if let ctx = overrideContext {
            return store.hosts.first { $0.id == ctx.hostId }
        }
        return store.activeHost
    }

    private var activeScopeInfo: (scopeKey: String, workspacePath: String, coordinatorId: String, projectName: String) {
        if let ctx = overrideContext {
            return (ctx.scopeKey, ctx.workspacePath, ctx.coordinatorId, ctx.projectName)
        }
        guard let host = activeHost else { return ("", "", "", "") }
        let projects = store.snapshotsByHostId[host.id]?.projects ?? []
        let matched = projects.first { $0.scopeKey == store.activeScopeKey } ?? projects.first
        return (
            matched?.scopeKey ?? "",
            matched?.workspacePath ?? "",
            matched?.coordinatorId ?? "",
            matched?.projectName ?? host.name
        )
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let host = activeHost,
               let originURL = try? OriginSecurityPolicy.validateOrigin(host.origin),
               !store.unauthorizedHostIds.contains(host.id) {
                let info = activeScopeInfo

                if let loadErrorMessage {
                    APTSectionCard(padding: 12, borderColor: theme.danger.opacity(0.4), background: theme.dangerSoft) {
                        HStack {
                            Text(loadErrorMessage)
                                .font(.system(size: 12.5))
                                .foregroundStyle(theme.danger)
                            Spacer()
                            Button("重试") {
                                self.loadErrorMessage = nil
                                isReady = false
                                reloadNonce += 1
                            }
                            .font(.system(size: 12.5, weight: .semibold))
                        }
                    }
                    .padding(12)
                }

                ZStack {
                    APTBoardWebView(
                        host: host,
                        originURL: originURL,
                        scopeKey: info.scopeKey,
                        workspacePath: info.workspacePath,
                        coordinatorId: info.coordinatorId,
                        isVisible: true,
                        reloadNonce: reloadNonce,
                        store: store,
                        router: router,
                        onBoardReady: {
                            withAnimation(.easeOut(duration: 0.2)) {
                                isReady = true
                            }
                        },
                        onNavigationFinished: {
                            withAnimation(.easeOut(duration: 0.2)) {
                                isReady = true
                            }
                        },
                        onAuxFileCopied: { path in
                            copiedFileNotice = path
                        },
                        onOpenAuxFileStream: { rawUri in
                            let req = StreamingResourceRequest(
                                hostId: host.id,
                                scopeKey: info.scopeKey,
                                uri: rawUri
                            )
                            if isInspectorMode {
                                inspectorStreamingResource = req
                            } else {
                                router.activeStreamingResource = req
                            }
                        },
                        onLoadError: { err in
                            isReady = false
                            loadErrorMessage = err
                        }
                    )
                    .id(host.id)

                    if !isReady && loadErrorMessage == nil {
                        VStack(spacing: 10) {
                            ProgressView()
                            Text("正在安全加载 Zero-Fork APT 看板…")
                                .font(.system(size: 12.5))
                                .foregroundStyle(theme.textSecondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(theme.canvas.opacity(0.88))
                    }
                }
                .overlay(alignment: .top) {
                    if let copiedFileNotice {
                        HStack(spacing: 6) {
                            Image(systemName: "doc.on.clipboard")
                                .font(.system(size: 11.5))
                            Text("已打开：\(copiedFileNotice)")
                                .font(.system(size: 11.5, design: .monospaced))
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .foregroundStyle(theme.ok)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .aptLiquidGlassCapsule(fallbackFill: theme.card, fallbackBorder: theme.border)
                        .padding(.top, 10)
                        .padding(.horizontal, 16)
                        .task(id: copiedFileNotice) {
                            try? await Task.sleep(for: .seconds(2.0))
                            self.copiedFileNotice = nil
                        }
                    }
                }
                .toolbar {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        if !info.scopeKey.isEmpty {
                            Button {
                                let ctx = HostFilesBrowserContext(
                                    hostId: host.id,
                                    scopeKey: info.scopeKey,
                                    projectName: info.projectName
                                )
                                if isInspectorMode {
                                    inspectorFilesContext = ctx
                                } else {
                                    router.filesBrowserContext = ctx
                                }
                            } label: {
                                Image(systemName: "folder")
                            }
                            .accessibilityLabel("工作区文件")
                        }

                        Button {
                            isReady = false
                            loadErrorMessage = nil
                            reloadNonce += 1
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .accessibilityLabel("重载看板")
                    }
                }
                .onChange(of: host.id) { _, _ in
                    isReady = false
                    loadErrorMessage = nil
                    copiedFileNotice = nil
                }
            } else {
                APTSectionCard(padding: 20) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("尚未连接可用宿主机")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                        Text("配对或重新授权宿主机后，即可在此加载完整的 Zero-Fork APT 看板（零明文令牌注入）。")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.textSecondary)
                        Button("扫码配对宿主机") {
                            router.presentPairSheet(replacingHostId: activeHost?.id)
                        }
                        .font(.system(size: 13, weight: .semibold))
                        .padding(.horizontal, 14)
                        .frame(minHeight: 44)
                        .background(Capsule().fill(theme.accentSolid))
                        .foregroundStyle(theme.accentForeground)
                        .contentShape(Capsule())
                    }
                }
                .padding(16)
                Spacer()
            }
        }
        .background(theme.canvas.ignoresSafeArea())
        .onChange(of: store.activeHostId) { _, _ in
            isReady = false
            copiedFileNotice = nil
            loadErrorMessage = nil
            inspectorStreamingResource = nil
            inspectorFilesContext = nil
        }
        .sheet(item: $inspectorStreamingResource) { req in
            if let host = store.hosts.first(where: { $0.id == req.hostId }) {
                HostFileStreamSheet(
                    request: req,
                    host: host,
                    store: store,
                    onOpenThread: { threadRef in
                        inspectorStreamingResource = nil
                        router.isBoardInspectorPresented = false
                        router.openConversationOrThreadReference(
                            store: store,
                            hostId: host.id,
                            scopeKey: req.scopeKey,
                            coordinatorId: overrideContext?.coordinatorId ?? "",
                            reference: threadRef
                        )
                    },
                    onOpenWebURL: { url in
                        inspectorStreamingResource = nil
                        router.openExternalWebURL(url)
                    }
                )
            }
        }
        .sheet(item: $inspectorFilesContext) { ctx in
            if let host = store.hosts.first(where: { $0.id == ctx.hostId }) {
                HostFilesBrowserSheet(
                    host: host,
                    scopeKey: ctx.scopeKey,
                    projectName: ctx.projectName,
                    initialUri: ctx.initialUri,
                    store: store,
                    onSelectFile: { req in
                        inspectorFilesContext = nil
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(160))
                            inspectorStreamingResource = req
                        }
                    }
                )
            }
        }
    }
}

public struct BoardInspectorSheet: View {
    @Environment(\.dismiss) private var dismiss

    public let store: MultiHostStore
    public let router: AppRouter
    public let context: BoardFocusContext?

    public init(store: MultiHostStore, router: AppRouter, context: BoardFocusContext?) {
        self.store = store
        self.router = router
        self.context = context
    }

    public var body: some View {
        NavigationStack {
            BoardContainerView(
                store: store,
                router: router,
                overrideContext: context,
                isInspectorMode: true
            )
            .navigationTitle(context?.projectName ?? "APT 看板")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("收起") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

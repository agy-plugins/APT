import SwiftUI
import UIKit

@MainActor
public struct HostFileStreamSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme

    public let request: StreamingResourceRequest
    public let host: HostProfile
    public let store: MultiHostStore
    public let onOpenThread: ((String) -> Void)?
    public let onOpenWebURL: ((URL) -> Void)?

    @State private var pushedRequest: StreamingResourceRequest?
    @State private var internalSafariURL: StreamIdentifiableURL?

    public init(
        request: StreamingResourceRequest,
        host: HostProfile,
        store: MultiHostStore,
        onOpenThread: ((String) -> Void)? = nil,
        onOpenWebURL: ((URL) -> Void)? = nil
    ) {
        self.request = request
        self.host = host
        self.store = store
        self.onOpenThread = onOpenThread
        self.onOpenWebURL = onOpenWebURL
    }

    public var body: some View {
        NavigationStack {
            HostFileStreamDetailView(
                request: request,
                host: host,
                store: store,
                onOpenFile: { nextReq in
                    pushedRequest = nextReq
                },
                onOpenThread: { tid in
                    dismiss()
                    onOpenThread?(tid)
                },
                onOpenWebURL: { url in
                    openSafeWebURL(url)
                }
            )
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
            }
            .navigationDestination(item: $pushedRequest) { nextReq in
                HostFileStreamDetailView(
                    request: nextReq,
                    host: host,
                    store: store,
                    onOpenFile: { nestedReq in
                        pushedRequest = nestedReq
                    },
                    onOpenThread: { tid in
                        dismiss()
                        onOpenThread?(tid)
                    },
                    onOpenWebURL: { url in
                        openSafeWebURL(url)
                    }
                )
            }
            .sheet(item: $internalSafariURL) { item in
                SafariSheetView(url: item.url)
                    .ignoresSafeArea()
            }
        }
    }

    private func openSafeWebURL(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return
        }
        if let onOpenWebURL {
            dismiss()
            onOpenWebURL(url)
        } else {
            internalSafariURL = StreamIdentifiableURL(url: url)
        }
    }
}

private struct StreamIdentifiableURL: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

@MainActor
private struct HostFileStreamDetailView: View {
    @Environment(\.aptTheme) private var theme

    let request: StreamingResourceRequest
    let host: HostProfile
    let store: MultiHostStore
    let onOpenFile: (StreamingResourceRequest) -> Void
    let onOpenThread: (String) -> Void
    let onOpenWebURL: (URL) -> Void

    @State private var isLoading = false
    @State private var errorMessage: String?
    @State private var loadedImage: UIImage?
    @State private var loadedPDFData: Data?
    @State private var loadedText: String?
    @State private var quickLookURL: URL?
    @State private var shareFileURL: URL?
    @State private var showRawMarkdownSource = false
    @State private var copiedNotice: String?

    private var category: HostFileCategory {
        request.resolvedCategory
    }

    var body: some View {
        Group {
                if category == .video || category == .audio {
                    StreamingVideoPlayerView(
                        host: host,
                        scopeKey: request.scopeKey,
                        uri: request.uri,
                        displayName: request.displayName,
                        tokenVault: store.tokenVault
                    )
                } else if isLoading {
                    VStack(spacing: 12) {
                        ProgressView()
                        Text("正在从 \(host.name) 实时读取…")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.textSecondary)
                        Text(request.displayName)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(theme.textMuted)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let errorMessage {
                    ScrollView {
                        APTSectionCard(borderColor: theme.warn.opacity(0.4), background: theme.warnSoft) {
                            VStack(alignment: .leading, spacing: 10) {
                                Label("无法实时串流该文件", systemImage: "exclamationmark.triangle.fill")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(theme.warn)
                                Text(errorMessage)
                                    .font(.system(size: 13))
                                    .foregroundStyle(theme.textPrimary)
                                    .fixedSize(horizontal: false, vertical: true)
                                Text(request.uri)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(theme.textMuted)
                                Button("重试读取") {
                                    Task { await loadResource() }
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
                    }
                } else if let loadedImage {
                    ZoomableStreamImageView(image: loadedImage, title: request.displayName)
                } else if let loadedPDFData {
                    StreamingPDFView(data: loadedPDFData)
                } else if let loadedText {
                    textPreviewContent(loadedText)
                } else if let quickLookURL {
                    QuickLookStreamView(fileURL: quickLookURL)
                } else {
                    ContentUnavailableView("暂无预览内容", systemImage: "doc")
                }
            }
            .background(theme.canvas.ignoresSafeArea())
            .navigationTitle(request.displayName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if category == .markdown, loadedText != nil {
                        Button {
                            showRawMarkdownSource.toggle()
                        } label: {
                            Image(systemName: showRawMarkdownSource ? "doc.richtext" : "chevron.left.forwardslash.chevron.right")
                        }
                        .accessibilityLabel(showRawMarkdownSource ? "切换排版视图" : "查看源码")
                    }

                    if let shareFileURL {
                        ShareLink(item: shareFileURL) {
                            Image(systemName: "square.and.arrow.up")
                        }
                    }

                    Menu {
                        Button {
                            UIPasteboard.general.string = request.uri
                            copiedNotice = "已复制 URI"
                        } label: {
                            Label("复制文件 URI", systemImage: "link")
                        }
                        if let loadedText {
                            Button {
                                UIPasteboard.general.string = loadedText
                                copiedNotice = "已复制全文"
                            } label: {
                                Label("复制文件全文", systemImage: "doc.on.doc")
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
            }
            .overlay(alignment: .top) {
                if let copiedNotice {
                    Text(copiedNotice)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.ok)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .aptLiquidGlassCapsule(fallbackFill: theme.card, fallbackBorder: theme.border)
                        .padding(.top, 10)
                        .task(id: copiedNotice) {
                            try? await Task.sleep(for: .seconds(1.6))
                            self.copiedNotice = nil
                        }
                }
            }
        .task(id: request.id) {
            if category != .video && category != .audio {
                await loadResource()
            }
        }
        .onDisappear {
            cleanupTempFiles()
        }
    }

    private func textPreviewContent(_ text: String) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    APTStatusPill(host.name, tone: .neutral)
                    APTStatusPill("实时流式读取", tone: .ok)
                    Spacer()
                }

                if category == .markdown && !showRawMarkdownSource {
                    MarkdownMessageView(
                        markdown: text,
                        onOpenFile: { rawTarget, displayName, fileCategory in
                            let trimmed = rawTarget.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !trimmed.isEmpty else { return }
                            onOpenFile(
                                StreamingResourceRequest(
                                    hostId: host.id,
                                    scopeKey: request.scopeKey,
                                    uri: trimmed,
                                    displayName: displayName,
                                    categoryHint: fileCategory
                                )
                            )
                        },
                        onOpenThread: { tid in
                            onOpenThread(tid)
                        },
                        onOpenWebURL: { url in
                            onOpenWebURL(url)
                        }
                    )
                } else {
                    ScrollView(.horizontal, showsIndicators: true) {
                        Text(text)
                            .font(.system(size: 12.5, design: .monospaced))
                            .foregroundStyle(theme.textPrimary)
                            .textSelection(.enabled)
                            .padding(12)
                    }
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(theme.card))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(theme.border, lineWidth: 1))
                }
            }
            .padding(16)
        }
    }

    private func loadResource() async {
        cleanupTempFiles()
        shareFileURL = nil
        quickLookURL = nil
        loadedImage = nil
        loadedPDFData = nil
        loadedText = nil
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }

        let startedAt = ContinuousClock.now
        let categoryTag = category.rawValue

        do {
            let maxBytes = category == .pdf ? 32 * 1024 * 1024 : 24 * 1024 * 1024
            let (data, _) = try await store.client.fetchStreamFileData(
                host: host,
                scopeKey: request.scopeKey,
                uri: request.uri,
                maxBytes: maxBytes
            )
            let elapsed = startedAt.duration(to: .now)
            let durationMs = max(0, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
            // 严禁记录 uri、displayName 或 scopeKey 原文，仅记录脱敏类型与耗时
            ClientDiagnosticsStore.shared.record(
                level: .info,
                category: .stream,
                event: "file_stream_loaded",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                httpStatus: 200,
                durationMs: durationMs,
                hostOrigin: host.origin,
                meta: [
                    "fileCategory": .string(categoryTag),
                    "bytes": .int(data.count),
                ]
            )
            shareFileURL = writeTempPreviewFile(data: data, name: request.displayName)

            switch category {
            case .image:
                if let img = UIImage(data: data) {
                    self.loadedImage = img
                } else {
                    self.errorMessage = "无法解码图片数据（格式不受支持或文件为空）。"
                }
            case .pdf:
                self.loadedPDFData = data
            case .markdown, .sql, .code, .text:
                let maxCharsBytes = min(data.count, 4 * 1024 * 1024)
                let slice = data.prefix(maxCharsBytes)
                if let utf8 = String(data: slice, encoding: .utf8) ?? String(data: slice, encoding: .isoLatin1) {
                    if data.count > maxCharsBytes {
                        self.loadedText = utf8 + "\n\n// [文件超过 4 MB，已截断显示前段内容]"
                    } else {
                        self.loadedText = utf8
                    }
                } else if let tempURL = shareFileURL {
                    self.quickLookURL = tempURL
                }
            case .binary, .video, .audio:
                if let tempURL = shareFileURL {
                    self.quickLookURL = tempURL
                }
            }
        } catch is CancellationError {
            return
        } catch let err as APTRemoteError {
            let elapsed = startedAt.duration(to: .now)
            let durationMs = max(0, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
            ClientDiagnosticsStore.shared.record(
                level: .error,
                category: .stream,
                event: "file_stream_failed",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                durationMs: durationMs,
                errorCode: err.diagnosticCode,
                hostOrigin: host.origin,
                meta: ["fileCategory": .string(categoryTag)]
            )
            self.errorMessage = err.friendlyV2FeatureMessage(featureName: "实时文件串流", apiRevision: host.apiRevision)
        } catch {
            let elapsed = startedAt.duration(to: .now)
            let durationMs = max(0, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
            ClientDiagnosticsStore.shared.record(
                level: .error,
                category: .stream,
                event: "file_stream_failed",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                durationMs: durationMs,
                errorCode: "stream_error",
                hostOrigin: host.origin,
                meta: ["fileCategory": .string(categoryTag)]
            )
            self.errorMessage = error.localizedDescription
        }
    }

    private func writeTempPreviewFile(data: Data, name: String) -> URL? {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("apt-stream-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let rawLast = (name as NSString).lastPathComponent
        var safeName = rawLast
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .replacingOccurrences(of: "\0", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        while safeName.hasPrefix(".") {
            safeName.removeFirst()
        }
        if safeName.isEmpty || safeName == "." || safeName == ".." {
            safeName = "preview.dat"
        }
        let url = dir.appendingPathComponent(safeName, isDirectory: false)
        do {
            try data.write(to: url, options: [.atomic, .completeFileProtection])
            return url
        } catch {
            return nil
        }
    }

    private func cleanupTempFiles() {
        if let shareFileURL {
            try? FileManager.default.removeItem(at: shareFileURL.deletingLastPathComponent())
        }
        if let quickLookURL {
            try? FileManager.default.removeItem(at: quickLookURL.deletingLastPathComponent())
        }
    }
}

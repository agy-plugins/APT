import SwiftUI

@MainActor
public struct HostFilesBrowserSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let scopeKey: String
    public let projectName: String
    public let initialUri: String?
    public let store: MultiHostStore
    public let onSelectFile: (StreamingResourceRequest) -> Void

    @State private var currentUri: String?
    @State private var response: FilesListResponse?
    @State private var isLoading = false
    @State private var errorMessage: String?

    public init(
        host: HostProfile,
        scopeKey: String,
        projectName: String,
        initialUri: String? = nil,
        store: MultiHostStore,
        onSelectFile: @escaping (StreamingResourceRequest) -> Void
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.projectName = projectName
        self.initialUri = initialUri
        self.store = store
        self.onSelectFile = onSelectFile
        self._currentUri = State(initialValue: initialUri)
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let roots = response?.roots, !roots.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(roots) { root in
                                let isActive = response?.currentUri == root.uri
                                Button {
                                    Task { await loadDirectory(uri: root.uri) }
                                } label: {
                                    Text(root.label)
                                        .font(.system(size: 12.5, weight: isActive ? .semibold : .medium))
                                        .foregroundStyle(isActive ? theme.accentForeground : theme.textPrimary)
                                        .padding(.horizontal, 12)
                                        .frame(minHeight: 44)
                                        .background(Capsule().fill(isActive ? theme.accentSolid : theme.elevated))
                                        .contentShape(Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                    }
                    APTHairlineDivider()
                }

                if isLoading && response == nil {
                    Spacer()
                    ProgressView("正在读取 \(host.name) 工作区目录…")
                    Spacer()
                } else if let errorMessage {
                    ScrollView {
                        APTSectionCard(borderColor: theme.warn.opacity(0.4), background: theme.warnSoft) {
                            VStack(alignment: .leading, spacing: 8) {
                                Label("无法浏览宿主机文件", systemImage: "folder.badge.questionmark")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(theme.warn)
                                Text(errorMessage)
                                    .font(.system(size: 13))
                                    .foregroundStyle(theme.textPrimary)
                                Button("重试") {
                                    Task { await loadDirectory(uri: currentUri) }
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
                } else if let resp = response {
                    List {
                        Section {
                            HStack(spacing: 8) {
                                Image(systemName: "folder.fill")
                                    .foregroundStyle(theme.accent)
                                Text(resp.currentLabel)
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(theme.textSecondary)
                                    .lineLimit(2)
                            }
                            .listRowBackground(theme.card)

                            if let parent = resp.parentUri {
                                Button {
                                    Task { await loadDirectory(uri: parent) }
                                } label: {
                                    Label("返回上级目录", systemImage: "arrow.uturn.backward")
                                        .font(.system(size: 14, weight: .medium))
                                        .foregroundStyle(theme.accent)
                                        .frame(minHeight: 44, alignment: .leading)
                                        .contentShape(Rectangle())
                                }
                                .listRowBackground(theme.card)
                            }
                        }

                        Section("目录与文件 (\(resp.entries.count))") {
                            if resp.entries.isEmpty {
                                Text("当前目录为空")
                                    .font(.system(size: 13))
                                    .foregroundStyle(theme.textMuted)
                            } else {
                                ForEach(resp.entries) { entry in
                                    Button {
                                        if entry.isDirectory {
                                            Task { await loadDirectory(uri: entry.uri) }
                                        } else {
                                            let req = StreamingResourceRequest(
                                                hostId: host.id,
                                                scopeKey: scopeKey,
                                                uri: entry.uri,
                                                displayName: entry.name,
                                                mimeTypeHint: entry.mimeType,
                                                categoryHint: entry.resolvedCategory
                                            )
                                            onSelectFile(req)
                                        }
                                    } label: {
                                        fileEntryRow(entry)
                                    }
                                    .buttonStyle(.plain)
                                    .listRowBackground(theme.card)
                                }
                            }
                        }
                        .listRowBackground(theme.card)
                    }
                    .listStyle(.insetGrouped)
                    .aptThemedListSurface(theme)
                }
            }
            .background(theme.canvas.ignoresSafeArea())
            .navigationTitle("\(projectName) / 工作区文件")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await loadDirectory(uri: currentUri) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(isLoading)
                }
            }
        }
        .task {
            await loadDirectory(uri: currentUri)
        }
    }

    private func fileEntryRow(_ entry: RemoteFileEntryDTO) -> some View {
        let cat = entry.resolvedCategory
        return HStack(spacing: 11) {
            if entry.isDirectory {
                Image(systemName: "folder.fill")
                    .font(.system(size: 16))
                    .foregroundStyle(theme.accent)
                    .frame(width: 26)
            } else {
                Image(systemName: cat.systemImage)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(cat.pillForeground(isDark: theme.isDark))
                    .frame(width: 26, height: 26)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(cat.pillBackground(isDark: theme.isDark))
                    )
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(entry.name)
                    .font(.system(size: 14, weight: entry.isDirectory ? .semibold : .medium))
                    .foregroundStyle(theme.textPrimary)
                    .lineLimit(1)

                if !entry.isDirectory {
                    Text(ByteCountFormatter.string(fromByteCount: entry.size, countStyle: .file))
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.textMuted)
                }
            }

            Spacer()

            Image(systemName: (!entry.isDirectory && (cat == .video || cat == .audio)) ? "play.circle" : "chevron.right")
                .font(.system(size: 13))
                .foregroundStyle(theme.textMuted)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    private func loadDirectory(uri: String?) async {
        isLoading = true
        errorMessage = nil
        currentUri = uri
        defer { isLoading = false }

        do {
            let res = try await store.client.fetchFilesList(host: host, scopeKey: scopeKey, uri: uri)
            self.response = res
        } catch let err as APTRemoteError {
            self.errorMessage = err.friendlyV2FeatureMessage(featureName: "宿主机文件浏览器", apiRevision: host.apiRevision)
        } catch {
            self.errorMessage = error.localizedDescription
        }
    }
}

import Observation
import SwiftUI
import UIKit

@MainActor
@Observable
public final class HostDiagnosticsController {
    public private(set) var ringStats: DiagnosticRingStats
    public private(set) var exportFileURL: URL?
    public private(set) var isUploading: Bool = false
    public private(set) var uploadReceipt: ClientDiagnosticsUploadResponse?
    public private(set) var legacy404Message: String?
    public private(set) var rateLimitMessage: String?
    public private(set) var uploadErrorMessage: String?
    public private(set) var transientFeedback: String?
    public private(set) var uploadSuccessCount: Int = 0

    private let diagnosticsStore: ClientDiagnosticsStore
    private let exportBaseDirectory: URL
    private let pasteboardWriter: @MainActor (String) -> Void
    private var exportTask: Task<Void, Never>?
    private var exportGeneration: Int = 0
    private var isDisappeared: Bool = false

    public init(
        diagnosticsStore: ClientDiagnosticsStore = .shared,
        exportBaseDirectory: URL = FileManager.default.temporaryDirectory,
        pasteboardWriter: @escaping @MainActor (String) -> Void = { UIPasteboard.general.string = $0 }
    ) {
        self.diagnosticsStore = diagnosticsStore
        self.exportBaseDirectory = exportBaseDirectory
        self.pasteboardWriter = pasteboardWriter
        self.ringStats = DiagnosticRingStats(
            capacityEvents: ClientDiagnosticsStore.defaultMaxEvents,
            capacityBytes: ClientDiagnosticsStore.defaultMaxBytes,
            bufferedEvents: 0,
            bufferedBytes: 0,
            totalRecorded: 0,
            evictedByCount: 0,
            evictedByBytes: 0,
            clientScrubbedCount: 0
        )
    }

    public func markAppeared() {
        isDisappeared = false
    }

    public func refreshState(host: HostProfile, store: MultiHostStore) async {
        ringStats = await diagnosticsStore.snapshotStats()
        await prepareExportFile(host: host, store: store)
    }

    public func prepareExportFile(host: HostProfile, store: MultiHostStore) async {
        guard !isDisappeared else { return }
        exportTask?.cancel()
        exportGeneration += 1
        let myGen = exportGeneration
        let summary = store.makeDiagnosticHostSummary(for: host)
        let storeRef = diagnosticsStore
        let baseDir = exportBaseDirectory

        let task = Task { [weak self] in
            do {
                let url = try await storeRef.writeTemporaryExportFile(
                    hostSummary: summary,
                    baseDirectory: baseDir
                )
                guard let self else {
                    Task.detached(priority: .utility) {
                        ClientDiagnosticsStore.cleanupTemporaryExportFiles(fileURL: url, baseDirectory: baseDir)
                    }
                    return
                }
                if Task.isCancelled || self.isDisappeared || self.exportGeneration != myGen {
                    Task.detached(priority: .utility) {
                        ClientDiagnosticsStore.cleanupTemporaryExportFiles(fileURL: url, baseDirectory: baseDir)
                    }
                    return
                }
                let previousURL = self.exportFileURL
                self.exportFileURL = url
                if let previousURL, previousURL != url {
                    Task.detached(priority: .utility) {
                        ClientDiagnosticsStore.cleanupTemporaryExportFiles(fileURL: previousURL, baseDirectory: baseDir)
                    }
                }
            } catch {
                // 临时文件创建失败时保留可用摘要复制兜底
            }
        }
        exportTask = task
        await task.value
    }

    @discardableResult
    public func cleanupExportFiles() -> Task<Void, Never> {
        isDisappeared = true
        exportGeneration += 1
        exportTask?.cancel()
        exportTask = nil
        exportFileURL = nil
        let baseDir = exportBaseDirectory
        return Task.detached(priority: .utility) {
            ClientDiagnosticsStore.cleanupTemporaryExportFiles(fileURL: nil, baseDirectory: baseDir)
        }
    }

    public func uploadDiagnostics(host: HostProfile, store: MultiHostStore) async {
        guard !isUploading else { return }
        isUploading = true
        uploadReceipt = nil
        legacy404Message = nil
        rateLimitMessage = nil
        uploadErrorMessage = nil
        defer { isUploading = false }

        let hostSummary = store.makeDiagnosticHostSummary(for: host)
        let startedAt = ContinuousClock.now

        do {
            let (boundedPayload, payloadData) = try await diagnosticsStore.encodeBoundedPayload(
                trigger: .manual,
                hostSummary: hostSummary,
                maxBodyBytes: ClientDiagnosticsStore.maxUploadBodyBytes
            )

            let response: ClientDiagnosticsUploadResponse
            do {
                response = try await store.client.uploadClientDiagnostics(host: host, payloadData: payloadData)
            } catch let err as APTRemoteError {
                if case .serverError(let statusCode, _, _, _) = err, statusCode == 413 {
                    // 若服务端命中 413，按更紧预算自动裁剪最旧事件尾部后重试一次（严禁无限重试）
                    let tightenedBudget = max(8 * 1024, payloadData.count / 2)
                    let (_, trimmedData) = try await diagnosticsStore.encodeBoundedPayload(
                        trigger: .manual,
                        hostSummary: hostSummary,
                        maxBodyBytes: tightenedBudget
                    )
                    response = try await store.client.uploadClientDiagnostics(host: host, payloadData: trimmedData)
                } else {
                    throw err
                }
            }

            let durationMs = Self.elapsedMs(since: startedAt)
            uploadReceipt = response
            uploadSuccessCount += 1
            await diagnosticsStore.recordAndWait(
                level: .info,
                category: .network,
                event: "diagnostics_upload_ok",
                routeTemplate: "/_r/api/v1/diagnostics/client-logs",
                method: "POST",
                httpStatus: 201,
                durationMs: durationMs,
                hostOrigin: host.origin,
                meta: [
                    "storedEvents": .int(response.storedEvents),
                    "clientEvents": .int(boundedPayload.events.count),
                    "scrubbedCount": .int(response.scrubbedCount),
                ]
            )
            await refreshState(host: host, store: store)
        } catch let err as APTRemoteError {
            let durationMs = Self.elapsedMs(since: startedAt)
            let statusVal: Int?
            switch err {
            case .unauthorized:
                statusVal = 401
            case .forbidden, .forbiddenReadonly:
                statusVal = 403
            case .rateLimited:
                statusVal = 429
            case .serverError(let status, _, _, _):
                statusVal = status
            default:
                statusVal = nil
            }
            // 上报自身失败仅记 1 条本地事件，绝不自动重试，绝不污染 MultiHostStore 宿主冷却态
            await diagnosticsStore.recordAndWait(
                level: .warn,
                category: .network,
                event: "diagnostics_upload_failed",
                routeTemplate: "/_r/api/v1/diagnostics/client-logs",
                method: "POST",
                httpStatus: statusVal,
                durationMs: durationMs,
                errorCode: err.diagnosticCode,
                hostOrigin: host.origin
            )
            await refreshState(host: host, store: store)

            if err.isUnsupportedEndpoint404 {
                let rev = store.snapshotsByHostId[host.id]?.apiRevision ?? host.apiRevision
                let baseMsg = Self.trimTrailingSentencePunctuation(
                    err.friendlyV2FeatureMessage(featureName: "一键上报脱敏诊断日志", apiRevision: rev)
                )
                legacy404Message = "\(baseMsg)；需桌面端插件 rev >= 45，您可使用下方「导出脱敏 JSON」或「复制脱敏摘要」离线导出。"
            } else if case .rateLimited(let retryAfterSec, _) = err {
                rateLimitMessage = "诊断上报触发独立限流，请等待 \(retryAfterSec) 秒后再试；不影响正常会话轮询，仍可使用下方离线导出。"
            } else if case .unauthorized = err {
                uploadErrorMessage = "当前宿主机授权已失效，无法直传上报；您仍可使用下方「导出脱敏 JSON」或「复制脱敏摘要」离线导出。"
            } else {
                uploadErrorMessage = Self.appendOfflineFallbackHint(err.localizedDescription)
            }
        } catch {
            let durationMs = Self.elapsedMs(since: startedAt)
            await diagnosticsStore.recordAndWait(
                level: .error,
                category: .network,
                event: "diagnostics_upload_failed",
                routeTemplate: "/_r/api/v1/diagnostics/client-logs",
                method: "POST",
                durationMs: durationMs,
                errorCode: "diagnostics_upload_error",
                hostOrigin: host.origin
            )
            await refreshState(host: host, store: store)
            uploadErrorMessage = Self.appendOfflineFallbackHint(error.localizedDescription)
        }
    }

    public func copyPlainTextSummary(host: HostProfile, store: MultiHostStore) async {
        let hostSummary = store.makeDiagnosticHostSummary(for: host)
        let summaryText = await diagnosticsStore.buildPlainTextSummary(hostSummary: hostSummary)
        pasteboardWriter(summaryText)
        transientFeedback = "已复制脱敏摘要"
    }

    public func copyReportId(_ reportId: String) {
        pasteboardWriter(reportId)
        transientFeedback = "已复制 reportId"
    }

    public func clearBuffer(host: HostProfile, store: MultiHostStore) async {
        await diagnosticsStore.clear()
        uploadReceipt = nil
        legacy404Message = nil
        rateLimitMessage = nil
        uploadErrorMessage = nil
        await refreshState(host: host, store: store)
        transientFeedback = "已清空本机诊断缓冲"
    }

    public func clearTransientFeedback() {
        transientFeedback = nil
    }

    private static func trimTrailingSentencePunctuation(_ text: String) -> String {
        let trimSet = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "。；;."))
        return text.trimmingCharacters(in: trimSet)
    }

    private static func appendOfflineFallbackHint(_ rawMessage: String) -> String {
        let base = trimTrailingSentencePunctuation(rawMessage)
        if base.isEmpty {
            return "仍可使用下方离线导出兜底。"
        }
        return "\(base)；仍可使用下方离线导出兜底。"
    }

    private static func elapsedMs(since startedAt: ContinuousClock.Instant) -> Int {
        let elapsed = startedAt.duration(to: .now)
        let ms = Int(elapsed.components.seconds * 1000)
            + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
        return min(600_000, max(0, ms))
    }
}

public struct HostDetailSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let host: HostProfile
    public let store: MultiHostStore
    public let router: AppRouter

    @State private var devices: [RemoteDeviceDTO] = []
    @State private var isLoadingDevices = false
    @State private var errorMessage: String?
    @State private var renameText: String = ""
    @State private var confirmRevokeAll = false
    @State private var revokeFailureForceLocalAlert = false
    @State private var revokeFailureMessage = ""
    @State private var isWorking = false
    @State private var diagnosticsController = HostDiagnosticsController()

    public init(host: HostProfile, store: MultiHostStore, router: AppRouter) {
        self.host = host
        self.store = store
        self.router = router
    }

    private var snapshot: HostRuntimeSnapshot? {
        store.snapshotsByHostId[host.id]
    }

    public var body: some View {
        NavigationStack {
            List {
                Section("宿主机概况") {
                    LabeledContent("名称", value: snapshot?.hostName ?? host.name)
                    LabeledContent("Origin") {
                        Text(host.origin)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(theme.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    LabeledContent("授权角色", value: host.role.displayName)
                    LabeledContent("连接状态", value: snapshot?.status.displayLabel ?? "同步中")
                    LabeledContent("API Revision", value: "rev \(snapshot?.apiRevision ?? host.apiRevision)")
                    if let lat = snapshot?.latencyMs {
                        LabeledContent("最近延迟", value: "\(lat) ms")
                    }
                }
                .listRowBackground(theme.card)

                Section("重命名备注") {
                    HStack {
                        TextField("宿主机显示名", text: $renameText)
                        Button("保存") {
                            store.renameHost(host.id, to: renameText)
                        }
                        .disabled(renameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                .listRowBackground(theme.card)

                diagnosticsSection

                if snapshot?.status == .unauthorized || store.unauthorizedHostIds.contains(host.id) {
                    Section {
                        Button {
                            router.pendingPairAfterSwitcherDismiss = .replace(host.id)
                            router.hostDetailTarget = nil
                            router.isHostSwitcherPresented = false
                            dismiss()
                        } label: {
                            Label("重新扫码配对覆盖令牌", systemImage: "qrcode.viewfinder")
                                .foregroundStyle(theme.warn)
                        }
                    }
                    .listRowBackground(theme.card)
                }

                Section("已授权设备") {
                    if isLoadingDevices {
                        ProgressView("加载设备列表…")
                    } else if let errorMessage {
                        Text(errorMessage)
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.danger)
                    } else if devices.isEmpty {
                        Text("暂无设备记录或未拉取")
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.textMuted)
                    } else {
                        ForEach(devices) { dev in
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(dev.name)
                                            .font(.system(size: 14, weight: .semibold))
                                            .lineLimit(1)
                                            .truncationMode(.tail)
                                        if dev.id == host.deviceId {
                                            APTStatusPill("本机", tone: .accent)
                                                .fixedSize(horizontal: true, vertical: false)
                                        }
                                        APTStatusPill(dev.role.displayName, tone: .neutral)
                                            .fixedSize(horizontal: true, vertical: false)
                                        if dev.isRevoked {
                                            APTStatusPill("已吊销", tone: .danger)
                                                .fixedSize(horizontal: true, vertical: false)
                                        }
                                    }
                                    Text("平台: \(dev.platform.isEmpty ? "unknown" : dev.platform)  IP: \(dev.lastIp.isEmpty ? "-" : dev.lastIp)")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(theme.textMuted)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                Spacer(minLength: 4)
                                if !dev.isRevoked && (host.role == .control || dev.id == host.deviceId) {
                                    Button("吊销", role: .destructive) {
                                        Task { await revokeSingleDevice(dev) }
                                    }
                                    .font(.system(size: 12.5, weight: .medium))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .disabled(isWorking)
                                }
                            }
                        }
                    }
                }
                .listRowBackground(theme.card)

                Section("凭证与注销") {
                    Button(role: .destructive) {
                        Task { await revokeSelf() }
                    } label: {
                        Label("退出并吊销本机授权", systemImage: "rectangle.portrait.and.arrow.right")
                    }
                    .disabled(isWorking)

                    if host.role == .control {
                        Button(role: .destructive) {
                            Task { await revokeOthers() }
                        } label: {
                            Label("吊销除本机外全部设备", systemImage: "person.2.slash")
                        }
                        .disabled(isWorking)

                        Button(role: .destructive) {
                            confirmRevokeAll = true
                        } label: {
                            Label("全部吊销并退出", systemImage: "xmark.shield")
                        }
                        .disabled(isWorking)
                    }

                    Button(role: .destructive) {
                        store.removeHostLocally(host.id)
                        dismiss()
                    } label: {
                        Label("仅从本地移除宿主机配置", systemImage: "trash")
                    }
                }
                .listRowBackground(theme.card)
            }
            .aptThemedListSurface(theme)
            .navigationTitle("宿主机管理")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task {
                            await loadDevices()
                            await diagnosticsController.refreshState(host: host, store: store)
                        }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .accessibilityLabel("刷新设备与诊断状态")
                }
            }
            .task {
                renameText = host.name
                diagnosticsController.markAppeared()
                async let devTask: Void = loadDevices()
                async let diagTask: Void = diagnosticsController.refreshState(host: host, store: store)
                _ = await (devTask, diagTask)
            }
            .onDisappear {
                diagnosticsController.cleanupExportFiles()
            }
            .alert("确认吊销所有设备？", isPresented: $confirmRevokeAll) {
                Button("全部吊销", role: .destructive) {
                    Task { await revokeAll() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("宿主机上的所有远程设备（包括当前 iPhone）都会立即失去访问权限，需重新扫码配对。")
            }
            .alert("远端吊销失败", isPresented: $revokeFailureForceLocalAlert) {
                Button("仍仅移除本地记录", role: .destructive) {
                    store.removeHostLocally(host.id)
                    dismiss()
                }
                Button("保留并取消", role: .cancel) {}
            } message: {
                Text("\(revokeFailureMessage)\n\n是否忽略远端失败并仅从本机移除该宿主机记录？")
            }
        }
    }

    private var diagnosticsSection: some View {
        let stats = diagnosticsController.ringStats
        let kbText = String(format: "%.1f", Double(stats.bufferedBytes) / 1024.0)

        return Section("诊断日志与排障") {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("已缓冲 \(stats.bufferedEvents) 条（约 \(kbText) KB）")
                            .font(.system(size: 14, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(theme.textPrimary)
                        if stats.totalRecorded > 0 || stats.clientScrubbedCount > 0 {
                            Text("累计记录 \(stats.totalRecorded) 条 / 本地脱敏 \(stats.clientScrubbedCount) 项")
                                .font(.system(size: 11.5))
                                .monospacedDigit()
                                .foregroundStyle(theme.textSecondary)
                        }
                    }
                    Spacer(minLength: 6)
                    APTStatusPill("仅元数据", tone: .neutral)
                        .fixedSize(horizontal: true, vertical: false)
                }

                Text("仅含脱敏网络与状态元数据，不含对话正文、附件或访问令牌")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)

                Button {
                    guard !diagnosticsController.isUploading else { return }
                    Task {
                        await diagnosticsController.uploadDiagnostics(host: host, store: store)
                    }
                } label: {
                    HStack(spacing: 8) {
                        if diagnosticsController.isUploading {
                            ProgressView()
                                .tint(theme.accentForeground)
                                .controlSize(.small)
                            Text("正在上报脱敏诊断日志…")
                        } else {
                            Image(systemName: "arrow.up.doc.fill")
                            Text("一键上报本机宿主")
                        }
                    }
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(theme.accentForeground)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(theme.accentSolid)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .allowsHitTesting(!diagnosticsController.isUploading)
                .accessibilityLabel(diagnosticsController.isUploading ? "正在上报脱敏诊断日志" : "一键上报本机宿主")

                if let receipt = diagnosticsController.uploadReceipt {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("已上报至本机宿主", systemImage: "checkmark.circle.fill")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(theme.ok)

                        Text(receipt.reportId)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(theme.textPrimary)
                            .textSelection(.enabled)

                        let bytesStr = Self.formatDiagnosticsBytes(receipt.storedBytes)
                        Text("落盘 \(receipt.storedEvents) 条 / \(bytesStr) / 脱敏 \(receipt.scrubbedCount) 项")
                            .font(.system(size: 12))
                            .monospacedDigit()
                            .foregroundStyle(theme.textSecondary)

                        Button {
                            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
                                diagnosticsController.copyReportId(receipt.reportId)
                            }
                        } label: {
                            Label("复制 reportId", systemImage: "doc.on.doc")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(theme.textPrimary)
                                .padding(.horizontal, 12)
                                .frame(minWidth: 44, minHeight: 44)
                                .background(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .fill(theme.card)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .strokeBorder(theme.border, lineWidth: 0.75)
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(theme.okSoft)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(theme.ok.opacity(0.32), lineWidth: 0.75)
                    )
                    .transition(.opacity)
                }

                if let legacy404 = diagnosticsController.legacy404Message {
                    diagnosticsInlineNoticeCard(
                        icon: "arrow.up.circle.fill",
                        title: "宿主机暂不支持在线上报",
                        message: legacy404,
                        accent: theme.warn,
                        background: theme.warnSoft
                    )
                    .transition(.opacity)
                }

                if let rateLimitMsg = diagnosticsController.rateLimitMessage {
                    diagnosticsInlineNoticeCard(
                        icon: "hourglass",
                        title: "诊断上报限流等待",
                        message: rateLimitMsg,
                        accent: theme.warn,
                        background: theme.warnSoft
                    )
                    .transition(.opacity)
                }

                if let uploadErr = diagnosticsController.uploadErrorMessage {
                    diagnosticsInlineNoticeCard(
                        icon: "exclamationmark.triangle.fill",
                        title: "直传上报失败",
                        message: uploadErr,
                        accent: theme.danger,
                        background: theme.dangerSoft
                    )
                    .transition(.opacity)
                }

                if let feedback = diagnosticsController.transientFeedback {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(theme.ok)
                        Text(feedback)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(theme.ok)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Capsule(style: .continuous).fill(theme.okSoft))
                    .transition(.opacity)
                    .task(id: feedback) {
                        try? await Task.sleep(for: .seconds(1.8))
                        guard !Task.isCancelled else { return }
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
                            diagnosticsController.clearTransientFeedback()
                        }
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        if let exportURL = diagnosticsController.exportFileURL {
                            ShareLink(item: exportURL) {
                                diagnosticsSecondaryButtonLabel(
                                    title: "导出脱敏 JSON",
                                    systemImage: "square.and.arrow.up",
                                    foreground: theme.textPrimary
                                )
                            }
                            .buttonStyle(.plain)
                        } else {
                            Button {
                                Task { await diagnosticsController.prepareExportFile(host: host, store: store) }
                            } label: {
                                diagnosticsSecondaryButtonLabel(
                                    title: "导出脱敏 JSON",
                                    systemImage: "square.and.arrow.up",
                                    foreground: theme.textPrimary
                                )
                            }
                            .buttonStyle(.plain)
                        }

                        Button {
                            Task {
                                await diagnosticsController.copyPlainTextSummary(host: host, store: store)
                            }
                        } label: {
                            diagnosticsSecondaryButtonLabel(
                                title: "复制脱敏摘要",
                                systemImage: "doc.on.clipboard",
                                foreground: theme.textPrimary
                            )
                        }
                        .buttonStyle(.plain)
                    }

                    Button(role: .destructive) {
                        Task {
                            await diagnosticsController.clearBuffer(host: host, store: store)
                        }
                    } label: {
                        diagnosticsSecondaryButtonLabel(
                            title: "清空本机缓冲",
                            systemImage: "trash",
                            foreground: theme.danger
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 4)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: diagnosticsFeedbackAnimationKey)
            .sensoryFeedback(.success, trigger: diagnosticsController.uploadSuccessCount)
        }
        .listRowBackground(theme.card)
    }

    private var diagnosticsFeedbackAnimationKey: String {
        [
            diagnosticsController.uploadReceipt?.reportId ?? "",
            diagnosticsController.legacy404Message ?? "",
            diagnosticsController.rateLimitMessage ?? "",
            diagnosticsController.uploadErrorMessage ?? "",
            diagnosticsController.transientFeedback ?? "",
        ].joined(separator: "|")
    }

    private func diagnosticsSecondaryButtonLabel(
        title: String,
        systemImage: String,
        foreground: Color
    ) -> some View {
        Label(title, systemImage: systemImage)
            .font(.system(size: 13, weight: .medium))
            .lineLimit(1)
            .minimumScaleFactor(0.88)
            .foregroundStyle(foreground)
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(theme.elevated)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(theme.border, lineWidth: 0.75)
            )
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func diagnosticsInlineNoticeCard(
        icon: String,
        title: String,
        message: String,
        accent: Color,
        background: Color
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(title, systemImage: icon)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(accent)
            Text(message)
                .font(.system(size: 12.5))
                .foregroundStyle(theme.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(background)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(accent.opacity(0.32), lineWidth: 0.75)
        )
    }

    private static func formatDiagnosticsBytes(_ bytes: Int) -> String {
        if bytes < 1024 {
            return "\(bytes) B"
        }
        return String(format: "%.1f KB", Double(bytes) / 1024.0)
    }

    private func loadDevices() async {
        isLoadingDevices = true
        errorMessage = nil
        defer { isLoadingDevices = false }
        do {
            let res = try await store.client.fetchDevices(host: host)
            devices = res.devices
        } catch let err as APTRemoteError {
            if case .unauthorized(_, let msg) = err {
                store.markHostUnauthorized(host.id, message: msg)
            }
            errorMessage = err.localizedDescription
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revokeSingleDevice(_ dev: RemoteDeviceDTO) async {
        isWorking = true
        defer { isWorking = false }
        do {
            let isSelf = dev.id == host.deviceId
            let res = try await store.client.revokeDevice(
                host: host,
                request: RevokeDeviceRequest(deviceId: isSelf ? nil : dev.id, selfRevoke: isSelf ? true : nil)
            )
            if res.selfRevoked == true || isSelf {
                store.removeHostLocally(host.id)
                dismiss()
            } else {
                await loadDevices()
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revokeSelf() async {
        isWorking = true
        defer { isWorking = false }
        do {
            _ = try await store.client.revokeDevice(host: host, request: RevokeDeviceRequest(selfRevoke: true))
            store.removeHostLocally(host.id)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
            revokeFailureMessage = error.localizedDescription
            revokeFailureForceLocalAlert = true
        }
    }

    private func revokeOthers() async {
        isWorking = true
        defer { isWorking = false }
        do {
            _ = try await store.client.revokeDevice(host: host, request: RevokeDeviceRequest(all: true, exceptCurrent: true))
            await loadDevices()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revokeAll() async {
        isWorking = true
        defer { isWorking = false }
        do {
            _ = try await store.client.revokeDevice(host: host, request: RevokeDeviceRequest(all: true, exceptCurrent: false))
            store.removeHostLocally(host.id)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
            revokeFailureMessage = error.localizedDescription
            revokeFailureForceLocalAlert = true
        }
    }
}

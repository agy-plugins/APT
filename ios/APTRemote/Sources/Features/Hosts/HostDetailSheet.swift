import SwiftUI

public struct HostDetailSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme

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
                                        if dev.id == host.deviceId {
                                            APTStatusPill("本机", tone: .accent)
                                        }
                                        APTStatusPill(dev.role.displayName, tone: .neutral)
                                        if dev.isRevoked {
                                            APTStatusPill("已吊销", tone: .danger)
                                        }
                                    }
                                    Text("平台: \(dev.platform.isEmpty ? "unknown" : dev.platform)  IP: \(dev.lastIp.isEmpty ? "-" : dev.lastIp)")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(theme.textMuted)
                                }
                                Spacer()
                                if !dev.isRevoked && (host.role == .control || dev.id == host.deviceId) {
                                    Button("吊销", role: .destructive) {
                                        Task { await revokeSingleDevice(dev) }
                                    }
                                    .font(.system(size: 12.5, weight: .medium))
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
                        Task { await loadDevices() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                }
            }
            .task {
                renameText = host.name
                await loadDevices()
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

import Observation
import SwiftUI
import UIKit

@MainActor
@Observable
final class PairScannerBridgeModel {
    var scannedPayload: String?
    var unavailableNotice: String?
}

@MainActor
public struct PairHostSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme

    public enum PairingTab: String, CaseIterable, Identifiable {
        case qrOrLink = "扫码 / 链接"
        case shortCode = "8 位短码"
        public var id: String { rawValue }
    }

    public let store: MultiHostStore
    public let replacingHostId: UUID?

    @State private var selectedTab: PairingTab = .qrOrLink
    @State private var qrRawInput: String = ""
    @State private var manualOriginInput: String = ""
    @State private var shortCodeInput: String = ""
    @State private var deviceNameInput: String = ""
    @State private var scannerNotice: String?
    @State private var scannerModel = PairScannerBridgeModel()
    @State private var errorMessage: String?
    @State private var shortCodeLockedNotice: Bool = false
    @State private var isRedeeming: Bool = false

    public init(store: MultiHostStore, replacingHostId: UUID? = nil) {
        self.store = store
        self.replacingHostId = replacingHostId
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Picker("配对方式", selection: $selectedTab) {
                        ForEach(PairingTab.allCases) { tab in
                            Text(tab.rawValue).tag(tab)
                        }
                    }
                    .pickerStyle(.segmented)

                    APTSectionCard {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("设备名称（显示于宿主机授权列表）")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(theme.textSecondary)
                            TextField("例如：My iPhone", text: $deviceNameInput)
                                .textFieldStyle(.plain)
                                .padding(10)
                                .background(RoundedRectangle(cornerRadius: 10).fill(theme.elevated))
                                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(theme.border, lineWidth: 1))
                        }
                    }

                    if selectedTab == .qrOrLink {
                        qrPairingSection
                    } else {
                        shortCodePairingSection
                    }

                    if shortCodeLockedNotice {
                        APTSectionCard(borderColor: theme.warn.opacity(0.45), background: theme.warnSoft) {
                            VStack(alignment: .leading, spacing: 8) {
                                Label("短码通道已锁定", systemImage: "lock.trianglebadge.exclamationmark")
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(theme.warn)
                                Text("连续输错 5 次短码已锁定本次会话的短码通道，但扫描宿主机二维码仍可正常完成配对。")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(theme.textSecondary)
                                Button("切回二维码配对") {
                                    selectedTab = .qrOrLink
                                }
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(theme.accent)
                            }
                        }
                    }

                    if let errorMessage {
                        APTSectionCard(borderColor: theme.danger.opacity(0.4), background: theme.dangerSoft) {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.octagon.fill")
                                    .foregroundStyle(theme.danger)
                                Text(errorMessage)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(theme.textPrimary)
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(theme.canvas.ignoresSafeArea())
            .navigationTitle(replacingHostId == nil ? "配对 APT 宿主机" : "重新授权宿主机")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if deviceNameInput.isEmpty {
                    deviceNameInput = UIDevice.current.name
                }
            }
            .onChange(of: scannerModel.scannedPayload) { _, newValue in
                if let payload = newValue, !payload.isEmpty {
                    qrRawInput = payload
                    scannerModel.scannedPayload = nil
                    Task { await redeemQRInput(payload) }
                }
            }
            .onChange(of: scannerModel.unavailableNotice) { _, msg in
                if let msg {
                    scannerNotice = msg
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
            }
        }
    }

    private var qrPairingSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            if QRScannerRepresentable.isCameraScannerSupported {
                let model = scannerModel
                QRScannerRepresentable(
                    onScanned: { payload in
                        model.scannedPayload = payload
                    },
                    onUnavailable: { msg in
                        model.unavailableNotice = msg
                    }
                )
                .frame(height: 220)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(theme.strongBorder, lineWidth: 1)
                )
            } else {
                APTSectionCard {
                    HStack(spacing: 10) {
                        Image(systemName: "camera.metering.unknown")
                            .font(.system(size: 20))
                            .foregroundStyle(theme.textSecondary)
                        Text(scannerNotice ?? "当前运行环境不支持相机扫描（如模拟器），可直接粘贴配对 JSON / 链接或切至 8 位短码。")
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.textSecondary)
                    }
                }
            }

            APTSectionCard {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("粘贴配对 JSON 或 /_r/pair#p=... 链接")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                        Spacer()
                        Button("粘贴剪贴板") {
                            if let clip = UIPasteboard.general.string {
                                qrRawInput = clip
                            }
                        }
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.accent)
                    }

                    TextEditor(text: $qrRawInput)
                        .font(.system(size: 12, design: .monospaced))
                        .frame(minHeight: 82)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                        .background(RoundedRectangle(cornerRadius: 10).fill(theme.elevated))
                        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(theme.border, lineWidth: 1))

                    Button {
                        Task { await redeemQRInput(qrRawInput) }
                    } label: {
                        HStack {
                            Spacer()
                            if isRedeeming {
                                ProgressView().tint(theme.accentForeground)
                            } else {
                                Text("验证并绑定宿主机")
                                    .font(.system(size: 14, weight: .semibold))
                            }
                            Spacer()
                        }
                        .padding(.vertical, 11)
                        .background(RoundedRectangle(cornerRadius: 11).fill(theme.accentSolid))
                        .foregroundStyle(theme.accentForeground)
                    }
                    .disabled(isRedeeming || qrRawInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    private var shortCodePairingSection: some View {
        APTSectionCard {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("宿主机公网 Origin（须为 https://，仅 Debug 调试开关放行回环）")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                    TextField("https://my-pc.tailnet.ts.net", text: $manualOriginInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .font(.system(size: 13, design: .monospaced))
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 10).fill(theme.elevated))
                        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(theme.border, lineWidth: 1))
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("8 位无歧义配对短码（不含 0/1/I/L/O，自动忽略连字符）")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                    TextField("ABCD-2345", text: $shortCodeInput)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .font(.system(size: 17, weight: .bold, design: .monospaced))
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 10).fill(theme.elevated))
                        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(theme.border, lineWidth: 1))
                }

                Button {
                    Task { await redeemShortCode() }
                } label: {
                    HStack {
                        Spacer()
                        if isRedeeming {
                            ProgressView().tint(theme.accentForeground)
                        } else {
                            Text("兑换短码并绑定")
                                .font(.system(size: 14, weight: .semibold))
                        }
                        Spacer()
                    }
                    .padding(.vertical, 11)
                    .background(RoundedRectangle(cornerRadius: 11).fill(theme.accentSolid))
                    .foregroundStyle(theme.accentForeground)
                }
                .disabled(isRedeeming || manualOriginInput.isEmpty || shortCodeInput.isEmpty)
            }
        }
    }

    private func redeemQRInput(_ raw: String) async {
        errorMessage = nil
        shortCodeLockedNotice = false
        isRedeeming = true
        defer { isRedeeming = false }

        do {
            let parsed = try PairingPayloadParser.parse(raw)
            switch parsed {
            case .qrPayload(let payload, let originURL):
                _ = try await store.pairWithHost(
                    originURL: originURL,
                    pairToken: payload.pairToken,
                    shortCode: nil,
                    fallbackHostName: payload.hostName,
                    deviceName: deviceNameInput,
                    replacingHostId: replacingHostId
                )
                dismiss()
            case .pairURL(let originURL, let pairToken):
                _ = try await store.pairWithHost(
                    originURL: originURL,
                    pairToken: pairToken,
                    shortCode: nil,
                    fallbackHostName: originURL.host,
                    deviceName: deviceNameInput,
                    replacingHostId: replacingHostId
                )
                dismiss()
            case .shortCode(let code):
                shortCodeInput = code
                selectedTab = .shortCode
                errorMessage = "检测到 8 位短码 \(code)，请在上方补充宿主机 Origin 后提交。"
            }
        } catch let err as APTRemoteError {
            handlePairingError(err)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func redeemShortCode() async {
        errorMessage = nil
        shortCodeLockedNotice = false
        isRedeeming = true
        defer { isRedeeming = false }

        do {
            let originURL = try OriginSecurityPolicy.validateOrigin(manualOriginInput)
            let parsedCode = try PairingPayloadParser.parse(shortCodeInput)
            guard case .shortCode(let normalizedCode) = parsedCode else {
                throw APTRemoteError.invalidPairingInput("请输入 8 位合法无歧义短码")
            }
            _ = try await store.pairWithHost(
                originURL: originURL,
                pairToken: nil,
                shortCode: normalizedCode,
                fallbackHostName: originURL.host,
                deviceName: deviceNameInput,
                replacingHostId: replacingHostId
            )
            dismiss()
        } catch let err as APTRemoteError {
            handlePairingError(err)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func handlePairingError(_ err: APTRemoteError) {
        if case .shortCodeLocked = err {
            shortCodeLockedNotice = true
        }
        errorMessage = err.localizedDescription
    }
}

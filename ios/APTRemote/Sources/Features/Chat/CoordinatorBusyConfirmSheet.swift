import SwiftUI

public struct CoordinatorBusyConfirmSheet: View {
    @Environment(\.aptTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let state: BusyConfirmationState
    public let isSending: Bool
    public let errorMessage: String?
    public let onCancelAndSend: () -> Void
    public let onSendAnyway: () -> Void
    public let onDismiss: () -> Void

    @State private var showSendAnywayDisclosure = false
    @State private var showFinalSendAnywayAlert = false

    public init(
        state: BusyConfirmationState,
        isSending: Bool,
        errorMessage: String? = nil,
        onCancelAndSend: @escaping () -> Void,
        onSendAnyway: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.state = state
        self.isSending = isSending
        self.errorMessage = errorMessage
        self.onCancelAndSend = onCancelAndSend
        self.onSendAnyway = onSendAnyway
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 12) {
                        APTSectionCard(borderColor: theme.warn.opacity(0.4), background: theme.warnSoft) {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 8) {
                                    Image(systemName: "bolt.badge.clock.fill")
                                        .foregroundStyle(theme.warn)
                                    Text(state.allowsSendAnyway ? "状态探测超时，无法确认总控是否仍在执行" : "总控当前正在运行中")
                                        .font(.system(size: 14.5, weight: .semibold))
                                        .foregroundStyle(theme.textPrimary)
                                }

                                if let stepTitle = state.liveState?.currentStepTitle, !stepTitle.isEmpty {
                                    Text("当前步骤：\(stepTitle)")
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(theme.textSecondary)
                                }
                                if let tool = state.liveState?.activeToolLabel, !tool.isEmpty {
                                    Text("活跃工具：\(tool)")
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle(theme.textMuted)
                                }
                                Text("RunState: \(state.runState)")
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(theme.textMuted)
                            }
                        }

                        if let errorMessage, !errorMessage.isEmpty {
                            APTSectionCard(padding: 11, borderColor: theme.danger.opacity(0.48), background: theme.dangerSoft) {
                                HStack(alignment: .top, spacing: 8) {
                                    Image(systemName: "xmark.octagon.fill")
                                        .font(.system(size: 14))
                                        .foregroundStyle(theme.danger)
                                        .padding(.top, 1)
                                    Text(errorMessage)
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundStyle(theme.textPrimary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            .transition(.opacity)
                        }
                    }
                    .animation(
                        reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.86),
                        value: errorMessage
                    )

                    VStack(spacing: 10) {
                        Button(action: onCancelAndSend) {
                            HStack {
                                Spacer()
                                if isSending {
                                    ProgressView().tint(theme.accentForeground)
                                } else {
                                    Text("先停再发（推荐，cancel_and_send）")
                                        .font(.system(size: 14, weight: .semibold))
                                }
                                Spacer()
                            }
                            .frame(minHeight: 44)
                            .background(RoundedRectangle(cornerRadius: 12).fill(theme.accentSolid))
                            .foregroundStyle(theme.accentForeground)
                            .contentShape(RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                        .disabled(isSending)

                        Button(action: onDismiss) {
                            Text("取消并保留草稿")
                                .font(.system(size: 14, weight: .medium))
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .background(RoundedRectangle(cornerRadius: 12).fill(theme.elevated))
                                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(theme.border, lineWidth: 1))
                                .foregroundStyle(theme.textPrimary)
                                .contentShape(RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                        .disabled(isSending)
                    }

                    // 严格契约：仅 UNKNOWN 探测超时态才提供带二次确认的 send_anyway
                    if state.allowsSendAnyway {
                        DisclosureGroup("高风险选项（仅状态未知时可用）", isExpanded: $showSendAnywayDisclosure) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("若总控实际仍在执行，强行投递可能导致上下文交错。请仅在确认其已空闲时使用。")
                                    .font(.system(size: 12))
                                    .foregroundStyle(theme.textSecondary)
                                Button(role: .destructive) {
                                    showFinalSendAnywayAlert = true
                                } label: {
                                    Text("仍继续发送（send_anyway）")
                                        .font(.system(size: 13, weight: .semibold))
                                        .frame(maxWidth: .infinity, minHeight: 44)
                                        .background(RoundedRectangle(cornerRadius: 10).fill(theme.dangerSoft))
                                        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(theme.danger.opacity(0.45), lineWidth: 1))
                                        .foregroundStyle(theme.danger)
                                        .contentShape(RoundedRectangle(cornerRadius: 10))
                                }
                                .buttonStyle(.plain)
                                .disabled(isSending)
                            }
                            .padding(.top, 8)
                        }
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                        .padding(.top, 2)
                    }
                }
                .padding(16)
            }
            .background(theme.canvas.ignoresSafeArea())
            .navigationTitle("总控忙碌确认")
            .navigationBarTitleDisplayMode(.inline)
            .alert("确认直接强行发送？", isPresented: $showFinalSendAnywayAlert) {
                Button("仍继续发送", role: .destructive) {
                    onSendAnyway()
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("将跳过取消流程直接投递消息（复用当前幂等请求 ID）。")
            }
        }
        .interactiveDismissDisabled(isSending)
        .presentationDetents([.medium, .large])
    }
}

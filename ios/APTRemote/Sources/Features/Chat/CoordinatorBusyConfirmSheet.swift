import SwiftUI

public struct CoordinatorBusyConfirmSheet: View {
    @Environment(\.aptTheme) private var theme

    public let state: BusyConfirmationState
    public let isSending: Bool
    public let onCancelAndSend: () -> Void
    public let onSendAnyway: () -> Void
    public let onDismiss: () -> Void

    @State private var showSendAnywayDisclosure = false
    @State private var showFinalSendAnywayAlert = false

    public init(
        state: BusyConfirmationState,
        isSending: Bool,
        onCancelAndSend: @escaping () -> Void,
        onSendAnyway: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.state = state
        self.isSending = isSending
        self.onCancelAndSend = onCancelAndSend
        self.onSendAnyway = onSendAnyway
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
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
                    .padding(.vertical, 12)
                    .background(RoundedRectangle(cornerRadius: 12).fill(theme.accentSolid))
                    .foregroundStyle(theme.accentForeground)
                }
                .disabled(isSending)

                Button(action: onDismiss) {
                    Text("取消并保留草稿")
                        .font(.system(size: 14, weight: .medium))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 11)
                        .background(RoundedRectangle(cornerRadius: 12).fill(theme.elevated))
                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(theme.border, lineWidth: 1))
                        .foregroundStyle(theme.textPrimary)
                }
                .disabled(isSending)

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
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .background(RoundedRectangle(cornerRadius: 10).fill(theme.dangerSoft))
                                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(theme.danger.opacity(0.45), lineWidth: 1))
                                    .foregroundStyle(theme.danger)
                            }
                            .disabled(isSending)
                        }
                        .padding(.top, 8)
                    }
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.textSecondary)
                    .padding(.top, 4)
                }

                Spacer()
            }
            .padding(16)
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
        .presentationDetents([.medium])
    }
}

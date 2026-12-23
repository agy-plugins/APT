import SwiftUI

public struct CoordinatorStateBanner: View {
    @Environment(\.aptTheme) private var theme

    public let hostName: String
    public let lsOnline: Bool
    public let waitingForUserLocked: Bool
    public let isControlRole: Bool
    public let isCanceling: Bool
    public let onShowWaitingDetail: () -> Void
    public let onEmergencyCancel: () -> Void

    public init(
        hostName: String,
        lsOnline: Bool,
        waitingForUserLocked: Bool,
        isControlRole: Bool,
        isCanceling: Bool,
        onShowWaitingDetail: @escaping () -> Void,
        onEmergencyCancel: @escaping () -> Void
    ) {
        self.hostName = hostName
        self.lsOnline = lsOnline
        self.waitingForUserLocked = waitingForUserLocked
        self.isControlRole = isControlRole
        self.isCanceling = isCanceling
        self.onShowWaitingDetail = onShowWaitingDetail
        self.onEmergencyCancel = onEmergencyCancel
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !lsOnline {
                LSOfflineBanner(hostName: hostName)
            }

            if waitingForUserLocked {
                // 不可关闭锁定条：仅开放「查看详情」与「紧急取消」，绝不提供强制绕过按钮
                APTSectionCard(borderColor: theme.warn.opacity(0.45), background: theme.warnSoft) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "lock.shield.fill")
                                .font(.system(size: 16))
                                .foregroundStyle(theme.warn)
                                .padding(.top, 1)
                            Text("总控正在等待桌面端人工审批或确认（无远程应答接口）")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(theme.textPrimary)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        HStack(spacing: 10) {
                            Button(action: onShowWaitingDetail) {
                                Text("查看详情")
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 36)
                                    .background(RoundedRectangle(cornerRadius: 9).fill(theme.elevated))
                                    .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(theme.border, lineWidth: 1))
                                    .foregroundStyle(theme.textPrimary)
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if isControlRole && lsOnline {
                                Button(role: .destructive) {
                                    guard !isCanceling else { return }
                                    onEmergencyCancel()
                                } label: {
                                    HStack(spacing: 5) {
                                        if isCanceling {
                                            ProgressView()
                                                .scaleEffect(0.75)
                                                .tint(theme.danger)
                                        }
                                        Text("紧急取消")
                                            .lineLimit(1)
                                            .fixedSize(horizontal: true, vertical: false)
                                    }
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 36)
                                    .background(RoundedRectangle(cornerRadius: 9).fill(theme.dangerSoft))
                                    .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(theme.danger.opacity(0.45), lineWidth: 1))
                                    .foregroundStyle(theme.danger)
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .allowsHitTesting(!isCanceling)
                            }

                            Spacer()
                        }
                    }
                }
            }
        }
    }
}

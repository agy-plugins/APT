import SwiftUI

public struct HostStatusRow: View {
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let snapshot: HostRuntimeSnapshot?
    public let isActive: Bool

    public init(host: HostProfile, snapshot: HostRuntimeSnapshot?, isActive: Bool) {
        self.host = host
        self.snapshot = snapshot
        self.isActive = isActive
    }

    private var status: HostConnectionStatus {
        snapshot?.status ?? .syncing
    }

    private var statusColor: Color {
        switch status {
        case .online: return theme.ok
        case .lsOffline, .rateLimited: return theme.warn
        case .syncing: return theme.accent
        case .unreachable, .unauthorized: return theme.danger
        }
    }

    public var body: some View {
        HStack(spacing: 12) {
            LivePulseDot(
                color: statusColor,
                isAnimating: status == .online || status == .syncing,
                size: 8
            )

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(snapshot?.hostName ?? host.name)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if host.role == .readonly {
                        APTStatusPill("只读观战", tone: .neutral)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    if isActive {
                        APTStatusPill("当前", tone: .accent)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }

                Text(host.origin)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(theme.textMuted)
                    .lineLimit(1)
                    .truncationMode(.middle)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        APTStatusPill(status.displayLabel, tone: toneForStatus(status))
                            .fixedSize(horizontal: true, vertical: false)
                        if let latency = snapshot?.latencyMs, status == .online || status == .lsOffline {
                            APTStatusPill("\(latency)ms", tone: .neutral, isMonospaced: true)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        if let projCount = snapshot?.projectCount, projCount > 0 {
                            APTStatusPill("\(projCount) 项目", tone: .neutral, isMonospaced: true)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        if let pending = snapshot?.pendingDecisionCount, pending > 0 {
                            APTStatusPill("\(pending) 待决策", tone: .warn, isMonospaced: true)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                }
            }

            Spacer(minLength: 0)
        }
    }

    private func toneForStatus(_ status: HostConnectionStatus) -> APTStatusTone {
        switch status {
        case .online: return .ok
        case .lsOffline, .rateLimited: return .warn
        case .syncing: return .accent
        case .unreachable, .unauthorized: return .danger
        }
    }
}

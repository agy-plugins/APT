import SwiftUI

public struct ThreadInboxRowView: View {
    @Environment(\.aptTheme) private var theme

    public let item: AggregatedProjectItem
    public let showsHostSubtitle: Bool

    public init(item: AggregatedProjectItem, showsHostSubtitle: Bool = true) {
        self.item = item
        self.showsHostSubtitle = showsHostSubtitle
    }

    private var isRunning: Bool {
        item.project.coordinatorLive?.isRunning == true || item.project.runningThreadCount > 0
    }

    private var isWaiting: Bool {
        item.project.coordinatorLive?.waitingForUserLocked == true || item.project.waitingThreadCount > 0
    }

    private static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoStandard: ISO8601DateFormatter = {
        ISO8601DateFormatter()
    }()

    private var relativeUpdatedText: String {
        let raw = item.project.updatedAt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return "" }
        let date = Self.isoWithFractional.date(from: raw) ?? Self.isoStandard.date(from: raw)
        guard let date else { return "" }
        let seconds = max(0, Int(Date().timeIntervalSince(date)))
        if seconds < 60 { return "刚刚" }
        if seconds < 3600 { return "\(seconds / 60)m" }
        if seconds < 86400 { return "\(seconds / 3600)h" }
        return "\(seconds / 86400)d"
    }

    public var body: some View {
        HStack(spacing: 12) {
            ZStack(alignment: .bottomTrailing) {
                APTProjectMonogramBadge(title: item.project.projectName, size: 30)

                if isRunning || isWaiting {
                    LivePulseDot(
                        color: isWaiting ? theme.warn : theme.ok,
                        isAnimating: isRunning,
                        size: 5.5
                    )
                    .padding(2)
                    .background(Circle().fill(theme.canvas))
                    .offset(x: 4, y: 4)
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(item.project.projectName)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)

                    if item.hostRole == .readonly {
                        APTStatusPill("只读", tone: .neutral)
                    }
                }

                if let stepTitle = item.project.coordinatorLive?.currentStepTitle, !stepTitle.isEmpty {
                    Text(stepTitle)
                        .font(.system(size: 12.5))
                        .foregroundStyle(theme.textSecondary)
                        .lineLimit(1)
                } else {
                    HStack(spacing: 6) {
                        if showsHostSubtitle {
                            Label(item.hostName, systemImage: "desktopcomputer")
                                .font(.system(size: 12))
                                .foregroundStyle(theme.textMuted)
                                .lineLimit(1)
                        }
                        if !item.project.defaultBranch.isEmpty {
                            Text(item.project.defaultBranch)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(theme.textMuted)
                                .lineLimit(1)
                        }
                    }
                }
            }

            Spacer(minLength: 6)

            VStack(alignment: .trailing, spacing: 3) {
                if !relativeUpdatedText.isEmpty {
                    Text(relativeUpdatedText)
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.textMuted)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }

                HStack(spacing: 5) {
                    if item.project.runningThreadCount > 0 {
                        Text("\(item.project.runningThreadCount) 运行中")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(theme.ok)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    } else if item.project.activeThreadCount > 0 {
                        Text("+\(item.project.activeThreadCount)")
                            .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(theme.ok)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    if item.project.openTodoCount > 0 {
                        Text("\(item.project.openTodoCount) 待办")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(theme.warn)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
            .layoutPriority(2)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 4)
        .contentShape(Rectangle())
    }
}

import SwiftUI

public struct ThreadInboxRowView: View {
    @Environment(\.aptTheme) private var theme

    public let item: AggregatedProjectItem

    public init(item: AggregatedProjectItem) {
        self.item = item
    }

    private var isRunning: Bool {
        item.project.coordinatorLive?.isRunning == true || item.project.runningThreadCount > 0
    }

    private var isWaiting: Bool {
        item.project.coordinatorLive?.waitingForUserLocked == true || item.project.waitingThreadCount > 0
    }

    private var dotColor: Color {
        if isWaiting { return theme.warn }
        if isRunning { return theme.ok }
        if !item.lsOnline { return theme.textMuted }
        return theme.accent
    }

    public var body: some View {
        APTSectionCard(padding: 12) {
            HStack(alignment: .top, spacing: 10) {
                LivePulseDot(color: dotColor, isAnimating: isRunning, size: 8)
                    .padding(.top, 5)

                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Text(item.project.projectName)
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(1)

                        APTStatusPill(item.hostName, tone: .neutral)

                        if item.hostRole == .readonly {
                            APTStatusPill("只读", tone: .neutral)
                        }
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(theme.textMuted)
                    }

                    if let stepTitle = item.project.coordinatorLive?.currentStepTitle, !stepTitle.isEmpty {
                        Text(stepTitle)
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.textSecondary)
                            .lineLimit(1)
                    }

                    HStack(spacing: 6) {
                        if !item.project.defaultBranch.isEmpty {
                            APTStatusPill(
                                item.project.defaultBranch,
                                tone: .accent,
                                systemImage: "arrow.triangle.branch",
                                isMonospaced: true
                            )
                        }
                        if item.project.runningThreadCount > 0 {
                            APTStatusPill("\(item.project.runningThreadCount) 运行中", tone: .ok, isPulsing: true, isMonospaced: true)
                        } else if item.project.activeThreadCount > 0 {
                            APTStatusPill("\(item.project.activeThreadCount) 活跃线程", tone: .neutral, isMonospaced: true)
                        }
                        if item.project.activeTaskCount > 0 {
                            APTStatusPill("\(item.project.activeTaskCount) 任务", tone: .neutral, isMonospaced: true)
                        }
                        if item.project.openTodoCount > 0 {
                            APTStatusPill("\(item.project.openTodoCount) 待办", tone: .warn, isMonospaced: true)
                        }
                    }
                }
            }
        }
    }
}

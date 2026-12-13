import SwiftUI

public enum RootDestination: String, CaseIterable, Identifiable, Sendable {
    case inbox
    case tasks
    case chat
    case board

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .inbox: return "收件箱"
        case .tasks: return "任务"
        case .chat: return "总控"
        case .board: return "看板"
        }
    }

    public var systemImage: String {
        switch self {
        case .inbox: return "tray.full"
        case .tasks: return "checklist"
        case .chat: return "bubble.left.and.text.bubble.right"
        case .board: return "rectangle.3.group"
        }
    }

    public var activeSystemImage: String {
        switch self {
        case .inbox: return "tray.full.fill"
        case .tasks: return "checklist.checked"
        case .chat: return "bubble.left.and.text.bubble.right.fill"
        case .board: return "rectangle.3.group.fill"
        }
    }
}

public struct FloatingPillDock: View {
    @Environment(\.aptTheme) private var theme

    @Binding public var selection: RootDestination
    public let pendingDecisionCount: Int
    public let activeTaskCount: Int
    public let isCoordinatorRunning: Bool

    public init(
        selection: Binding<RootDestination>,
        pendingDecisionCount: Int,
        activeTaskCount: Int,
        isCoordinatorRunning: Bool
    ) {
        self._selection = selection
        self.pendingDecisionCount = pendingDecisionCount
        self.activeTaskCount = activeTaskCount
        self.isCoordinatorRunning = isCoordinatorRunning
    }

    public var body: some View {
        HStack(spacing: 4) {
            ForEach(RootDestination.allCases) { item in
                let isSelected = selection == item
                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                        selection = item
                    }
                } label: {
                    HStack(spacing: 5) {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: isSelected ? item.activeSystemImage : item.systemImage)
                                .font(.system(size: 14, weight: isSelected ? .semibold : .medium))

                            if item == .chat && isCoordinatorRunning {
                                Circle()
                                    .fill(theme.ok)
                                    .frame(width: 6, height: 6)
                                    .offset(x: 4, y: -2)
                            }
                        }

                        Text(item.title)
                            .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
                            .lineLimit(1)

                        if item == .inbox && pendingDecisionCount > 0 {
                            badgeView(count: pendingDecisionCount, color: theme.danger)
                        } else if item == .tasks && activeTaskCount > 0 {
                            badgeView(
                                count: activeTaskCount,
                                color: isSelected ? theme.accentSolid : theme.textMuted
                            )
                        }
                    }
                    .foregroundStyle(isSelected ? theme.textPrimary : theme.textSecondary)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 8)
                    .background(
                        Capsule(style: .continuous)
                            .fill(isSelected ? theme.elevated : Color.clear)
                    )
                    .overlay(
                        Capsule(style: .continuous)
                            .strokeBorder(isSelected ? theme.strongBorder : Color.clear, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(5)
        .background(
            Capsule(style: .continuous)
                .fill(theme.shell.opacity(theme.isDark ? 0.92 : 0.96))
        )
        .overlay(
            Capsule(style: .continuous)
                .strokeBorder(theme.strongBorder, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(theme.isDark ? 0.42 : 0.12), radius: 18, x: 0, y: 8)
    }

    private func badgeView(count: Int, color: Color) -> some View {
        Text(count > 99 ? "99+" : "\(count)")
            .font(.system(size: 10, weight: .bold, design: .monospaced))
            .monospacedDigit()
            .foregroundStyle(Color.white)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(Capsule(style: .continuous).fill(color))
    }
}

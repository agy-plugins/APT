import SwiftUI

public struct TaskCardView: View {
    @Environment(\.aptTheme) private var theme

    public let item: AggregatedTaskItem
    public let onOpenTask: () -> Void
    public let onAdvanceNextTodo: ((String) -> Void)?
    public let onOpenCoordinator: () -> Void

    public init(
        item: AggregatedTaskItem,
        onOpenTask: @escaping () -> Void,
        onAdvanceNextTodo: ((String) -> Void)? = nil,
        onOpenCoordinator: @escaping () -> Void
    ) {
        self.item = item
        self.onOpenTask = onOpenTask
        self.onAdvanceNextTodo = onAdvanceNextTodo
        self.onOpenCoordinator = onOpenCoordinator
    }

    private var task: RemoteTaskDTO { item.task }

    private var statusTone: APTStatusTone {
        switch task.status {
        case .active: return .accent
        case .blocked: return .warn
        case .completed: return .ok
        case .archived: return .neutral
        }
    }

    private var progressRatio: Double {
        guard let rm = task.roadmapSummary, rm.total > 0 else { return 0 }
        return min(1.0, max(0.0, Double(rm.done) / Double(rm.total)))
    }

    public var body: some View {
        APTSectionCard(padding: 13) {
            VStack(alignment: .leading, spacing: 10) {
                Button(action: onOpenTask) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            APTStatusPill(task.localId, tone: statusTone, isMonospaced: true)
                            if !task.issueRef.isEmpty {
                                APTStatusPill(task.issueRef, tone: .neutral, isMonospaced: true)
                            }
                            APTStatusPill(item.hostName, tone: .neutral)
                            Spacer()
                            APTStatusPill(task.status.displayName, tone: statusTone)
                        }

                        Text(task.title)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                            .multilineTextAlignment(.leading)

                        if !task.labels.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 5) {
                                    ForEach(task.labels, id: \.self) { label in
                                        Text(label)
                                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                            .foregroundStyle(theme.textSecondary)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2.5)
                                            .background(Capsule().fill(theme.elevated))
                                            .overlay(Capsule().strokeBorder(theme.border, lineWidth: 1))
                                    }
                                }
                            }
                        }

                        if let rm = task.roadmapSummary, rm.total > 0 {
                            VStack(alignment: .leading, spacing: 5) {
                                HStack {
                                    Text("路线图进度")
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(theme.textSecondary)
                                    Spacer()
                                    Text("\(rm.done) / \(rm.total)")
                                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                        .monospacedDigit()
                                        .foregroundStyle(theme.textPrimary)
                                }

                                GeometryReader { geo in
                                    ZStack(alignment: .leading) {
                                        Capsule()
                                            .fill(theme.elevated)
                                        Capsule()
                                            .fill(rm.done == rm.total ? theme.ok : theme.accent)
                                            .frame(width: max(4, geo.size.width * progressRatio))
                                    }
                                }
                                .frame(height: 6)
                            }
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if let nextTodo = task.roadmapSummary?.nextTodo, !nextTodo.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.right.circle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.accent)
                        Text(nextTodo)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(2)
                        Spacer()
                        if item.hostRole == .control, let onAdvanceNextTodo {
                            Button {
                                onAdvanceNextTodo(nextTodo)
                            } label: {
                                Text("推进")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 4.5)
                                    .background(Capsule().fill(item.lsOnline ? theme.accentSoft : theme.elevated))
                                    .overlay(Capsule().strokeBorder(theme.border, lineWidth: 1))
                                    .foregroundStyle(item.lsOnline ? theme.accent : theme.textMuted)
                            }
                            .buttonStyle(.plain)
                            .disabled(!item.lsOnline)
                        }
                    }
                    .padding(9)
                    .background(RoundedRectangle(cornerRadius: 10).fill(theme.elevated))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(theme.border, lineWidth: 1))
                }

                if let linkedThreads = task.threads, !linkedThreads.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(linkedThreads.prefix(3)) { th in
                            Button(action: onOpenCoordinator) {
                                HStack(spacing: 6) {
                                    LivePulseDot(
                                        color: th.runState == "RUN_STATE_RUNNING" ? theme.ok : theme.textMuted,
                                        isAnimating: th.runState == "RUN_STATE_RUNNING",
                                        size: 5
                                    )
                                    Text(th.localId)
                                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(theme.accent)
                                    Text(th.title)
                                        .font(.system(size: 12))
                                        .foregroundStyle(theme.textSecondary)
                                        .lineLimit(1)
                                    Spacer()
                                    Text(th.engine)
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(theme.textMuted)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.top, 2)
                }
            }
        }
    }
}

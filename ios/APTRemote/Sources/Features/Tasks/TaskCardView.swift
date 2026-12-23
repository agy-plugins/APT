import SwiftUI

public struct TaskCardView: View {
    @Environment(\.aptTheme) private var theme

    public let item: AggregatedTaskItem
    public let showsHostBadge: Bool
    public let onOpenTask: () -> Void
    public let onAdvanceNextTodo: ((String) -> Void)?
    public let onOpenThread: (TaskThreadRefDTO) -> Void

    public init(
        item: AggregatedTaskItem,
        showsHostBadge: Bool = false,
        onOpenTask: @escaping () -> Void,
        onAdvanceNextTodo: ((String) -> Void)? = nil,
        onOpenThread: @escaping (TaskThreadRefDTO) -> Void
    ) {
        self.item = item
        self.showsHostBadge = showsHostBadge
        self.onOpenTask = onOpenTask
        self.onAdvanceNextTodo = onAdvanceNextTodo
        self.onOpenThread = onOpenThread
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

    private var formattedIssueRef: FormattedIssueRef {
        TaskIssueRefFormatter.format(task.issueRef)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Button(action: onOpenTask) {
                VStack(alignment: .leading, spacing: 7) {
                    HStack(spacing: 6) {
                        APTStatusPill(task.localId, tone: statusTone, isMonospaced: true)
                            .fixedSize(horizontal: true, vertical: false)
                            .layoutPriority(3)
                        if !formattedIssueRef.displayText.isEmpty {
                            APTStatusPill(
                                formattedIssueRef.displayText,
                                tone: .neutral,
                                systemImage: formattedIssueRef.externalURL != nil ? "link" : nil,
                                isMonospaced: true,
                                truncationMode: .middle
                            )
                            .layoutPriority(1)
                        }
                        if showsHostBadge {
                            APTStatusPill(item.hostName, tone: .neutral)
                                .frame(maxWidth: 96, alignment: .leading)
                                .layoutPriority(0)
                        }
                        Spacer(minLength: 4)
                        APTStatusPill(task.status.displayName, tone: statusTone)
                            .fixedSize(horizontal: true, vertical: false)
                            .layoutPriority(3)
                    }

                    Text(task.title)
                        .font(.system(size: 15.5, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if !task.labels.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 5) {
                                ForEach(task.labels, id: \.self) { label in
                                    Text(label)
                                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                        .foregroundStyle(theme.textSecondary)
                                        .lineLimit(1)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2.5)
                                        .background(Capsule().fill(theme.elevated))
                                }
                            }
                        }
                    }

                    if let rm = task.roadmapSummary, rm.total > 0 {
                        VStack(alignment: .leading, spacing: 4) {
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
                            .frame(height: 5)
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
                        .truncationMode(.tail)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    if item.hostRole == .control, let onAdvanceNextTodo {
                        Button {
                            onAdvanceNextTodo(nextTodo)
                        } label: {
                            Text("推进")
                                .font(.system(size: 12, weight: .semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 36)
                                .background(Capsule().fill(item.lsOnline ? theme.accentSoft : theme.elevated))
                                .foregroundStyle(item.lsOnline ? theme.accent : theme.textMuted)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!item.lsOnline)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(theme.elevated.opacity(0.65)))
            }

            if let linkedThreads = task.threads, !linkedThreads.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(linkedThreads.prefix(3)) { th in
                        Button {
                            onOpenThread(th)
                        } label: {
                            HStack(spacing: 7) {
                                LivePulseDot(
                                    color: th.runState == "RUN_STATE_RUNNING" ? theme.ok : theme.textMuted,
                                    isAnimating: th.runState == "RUN_STATE_RUNNING",
                                    size: 5
                                )
                                .fixedSize(horizontal: true, vertical: false)
                                Text(th.localId)
                                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(theme.accent)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                Text(th.title)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(theme.textSecondary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                Spacer(minLength: 4)
                                Text(th.engine)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(theme.textMuted)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(theme.textMuted)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

import SwiftUI

public struct TranscriptRowView: View {
    @Environment(\.aptTheme) private var theme

    public let item: TranscriptItemDTO
    @State private var isExpanded: Bool = false

    public init(item: TranscriptItemDTO) {
        self.item = item
    }

    public var body: some View {
        switch item.kind {
        case "user":
            userMessageView
        case "assistant":
            assistantMessageView
        case "trace":
            traceCardView
        case "task_result":
            taskResultCardView
        case "steps_card":
            stepsCardView
        case "task_brief":
            taskBriefCardView
        case "error":
            errorCardView
        default:
            if let text = item.text ?? item.summary ?? item.output, !text.isEmpty {
                APTSectionCard(padding: 11) {
                    Text(text)
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary)
                }
            }
        }
    }

    private var userMessageView: some View {
        HStack {
            Spacer(minLength: 36)
            VStack(alignment: .trailing, spacing: 4) {
                Text(item.text ?? "")
                    .font(.system(size: 14))
                    .foregroundStyle(theme.textPrimary)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(theme.accentSoft)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(theme.accent.opacity(0.32), lineWidth: 1)
                    )
            }
        }
    }

    private var assistantMessageView: some View {
        VStack(alignment: .leading, spacing: 6) {
            if item.isMilestone == true {
                HStack(spacing: 5) {
                    Image(systemName: "flag.fill")
                        .font(.system(size: 10))
                    Text("阶段进展")
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(theme.accent)
            }

            Text(item.text ?? "")
                .font(.system(size: 14))
                .foregroundStyle(theme.textPrimary)
                .textSelection(.enabled)
                .padding(.vertical, 4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var traceCardView: some View {
        APTSectionCard(padding: 10, background: theme.shell) {
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(theme.textMuted)
                        Image(systemName: "cpu")
                            .font(.system(size: 11.5))
                            .foregroundStyle(theme.accent)
                        Text(item.activeHeader?.isEmpty == false ? (item.activeHeader ?? "执行轨迹") : "思考与工具调用")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(theme.textSecondary)
                            .lineLimit(1)
                        Spacer()
                        if let sec = item.durationSec, sec > 0 {
                            APTStatusPill("\(sec)s", tone: .neutral, isMonospaced: true)
                        }
                    }
                }
                .buttonStyle(.plain)

                if isExpanded {
                    if let entries = item.entries, !entries.isEmpty {
                        VStack(alignment: .leading, spacing: 5) {
                            ForEach(Array(entries.enumerated()), id: \.offset) { _, entry in
                                HStack(alignment: .top, spacing: 6) {
                                    Text(entry.kind == "tool" ? (entry.toolName ?? "tool") : entry.kind)
                                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(theme.accent)
                                    Text(entry.label ?? entry.target ?? entry.text ?? "")
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(theme.textSecondary)
                                        .lineLimit(3)
                                }
                            }
                        }
                        .padding(.top, 4)
                    } else if let thinking = item.thinking, !thinking.isEmpty {
                        Text(thinking)
                            .font(.system(size: 12))
                            .foregroundStyle(theme.textMuted)
                    }
                }
            }
        }
    }

    private var taskResultCardView: some View {
        let isFailed = (item.exitCode ?? 0) != 0
        return APTSectionCard(
            padding: 11,
            borderColor: isFailed ? theme.danger.opacity(0.35) : theme.ok.opacity(0.30)
        ) {
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: isFailed ? "xmark.circle.fill" : "checkmark.circle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(isFailed ? theme.danger : theme.ok)
                        Text(item.title ?? item.threadLocalId ?? "子线程回报")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(1)
                        Spacer()
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 10))
                            .foregroundStyle(theme.textMuted)
                    }
                }
                .buttonStyle(.plain)

                if isExpanded, let bodyText = item.output ?? item.summary ?? item.text, !bodyText.isEmpty {
                    Text(bodyText)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(theme.textSecondary)
                        .textSelection(.enabled)
                }
            }
        }
    }

    private var stepsCardView: some View {
        APTSectionCard(padding: 11) {
            VStack(alignment: .leading, spacing: 6) {
                Text("当前推进步骤")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(theme.textSecondary)
                if let steps = item.steps {
                    ForEach(Array(steps.enumerated()), id: \.offset) { _, st in
                        HStack(spacing: 7) {
                            Image(systemName: iconForStepStatus(st.status))
                                .font(.system(size: 12))
                                .foregroundStyle(colorForStepStatus(st.status))
                            Text(st.title)
                                .font(.system(size: 12.5))
                                .foregroundStyle(theme.textPrimary)
                        }
                    }
                }
            }
        }
    }

    private var taskBriefCardView: some View {
        APTSectionCard(padding: 11) {
            VStack(alignment: .leading, spacing: 5) {
                APTStatusPill("任务指令", tone: .accent)
                if let taskText = item.taskText, !taskText.isEmpty {
                    Text(taskText)
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textPrimary)
                }
            }
        }
    }

    private var errorCardView: some View {
        APTSectionCard(padding: 11, borderColor: theme.danger.opacity(0.4), background: theme.dangerSoft) {
            Text(item.text ?? item.title ?? "执行发生异常")
                .font(.system(size: 12.5))
                .foregroundStyle(theme.danger)
        }
    }

    private func iconForStepStatus(_ status: String) -> String {
        switch status {
        case "done": return "checkmark.circle.fill"
        case "in_progress": return "arrow.triangle.2.circlepath.circle.fill"
        case "failed": return "xmark.circle.fill"
        default: return "circle"
        }
    }

    private func colorForStepStatus(_ status: String) -> Color {
        switch status {
        case "done": return theme.ok
        case "in_progress": return theme.accent
        case "failed": return theme.danger
        default: return theme.textMuted
        }
    }
}

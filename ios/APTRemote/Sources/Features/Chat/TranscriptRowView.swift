import SwiftUI
import UIKit

@MainActor
public struct TranscriptRowView: View {
    @Environment(\.aptTheme) private var theme

    public let item: TranscriptItemDTO
    public let host: HostProfile?
    public let scopeKey: String
    public let store: MultiHostStore?
    public let onOpenFile: (String, String, HostFileCategory) -> Void
    public let onOpenThread: (String) -> Void
    public let onOpenWebURL: (URL) -> Void

    @State private var isExpanded: Bool = false
    @State private var copiedAssistantText = false

    public init(
        item: TranscriptItemDTO,
        host: HostProfile? = nil,
        scopeKey: String = "",
        store: MultiHostStore? = nil,
        onOpenFile: @escaping (String, String, HostFileCategory) -> Void = { _, _, _ in },
        onOpenThread: @escaping (String) -> Void = { _ in },
        onOpenWebURL: @escaping (URL) -> Void = { _ in }
    ) {
        self.item = item
        self.host = host
        self.scopeKey = scopeKey
        self.store = store
        self.onOpenFile = onOpenFile
        self.onOpenThread = onOpenThread
        self.onOpenWebURL = onOpenWebURL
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
                    MarkdownMessageView(
                        markdown: text,
                        onOpenFile: onOpenFile,
                        onOpenThread: onOpenThread,
                        onOpenWebURL: onOpenWebURL
                    )
                }
            }
        }
    }

    private var userMessageView: some View {
        HStack {
            Spacer(minLength: 36)
            VStack(alignment: .trailing, spacing: 6) {
                if let attachments = item.attachments, !attachments.isEmpty {
                    messageAttachmentsView(attachments, alignRight: true)
                }

                if let text = item.text, !text.isEmpty {
                    Text(text)
                        .font(.system(size: 14.5))
                        .foregroundStyle(theme.textPrimary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(theme.accentSoft)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(theme.accent.opacity(0.28), lineWidth: 1)
                        )
                }
            }
        }
    }

    private var assistantMessageView: some View {
        VStack(alignment: .leading, spacing: 8) {
            if item.isMilestone == true {
                HStack(spacing: 5) {
                    Image(systemName: "flag.fill")
                        .font(.system(size: 10))
                    Text("阶段进展")
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(theme.accent)
            }

            if let text = item.text, !text.isEmpty {
                MarkdownMessageView(
                    markdown: text,
                    onOpenFile: onOpenFile,
                    onOpenThread: onOpenThread,
                    onOpenWebURL: onOpenWebURL
                )
            }

            if let attachments = item.attachments, !attachments.isEmpty {
                messageAttachmentsView(attachments, alignRight: false)
            }

            // Reference Screenshot 1 clean footer action bar
            if let raw = item.text, !raw.isEmpty {
                HStack(spacing: 6) {
                    Button {
                        UIPasteboard.general.string = raw
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        copiedAssistantText = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            copiedAssistantText = false
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: copiedAssistantText ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 12))
                            if copiedAssistantText {
                                Text("已复制")
                                    .font(.system(size: 11.5))
                            }
                        }
                        .foregroundStyle(copiedAssistantText ? theme.ok : theme.textMuted)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("复制回复")

                    ShareLink(item: raw) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: 12))
                            .foregroundStyle(theme.textMuted)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("分享回复")

                    if let formattedTime = formattedShortTime(item.createdAt) {
                        Text(formattedTime)
                            .font(.system(size: 11.5))
                            .foregroundStyle(theme.textMuted)
                            .padding(.leading, 4)
                    }

                    Spacer()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private func messageAttachmentsView(_ attachments: [RemoteMessageAttachmentDTO], alignRight: Bool) -> some View {
        VStack(alignment: alignRight ? .trailing : .leading, spacing: 6) {
            ForEach(attachments) { att in
                let cat = HostFileCategory.infer(
                    uri: att.uri,
                    mimeType: att.mimeType,
                    name: att.name,
                    categoryHint: att.category
                )
                if cat == .image, let host, let store, !att.uri.isEmpty {
                    AuthenticatedStreamImageView(
                        host: host,
                        scopeKey: scopeKey,
                        uri: att.uri,
                        displayName: att.name,
                        store: store,
                        onTap: {
                            onOpenFile(att.uri, att.name, .image)
                        }
                    )
                } else {
                    Button {
                        if !att.uri.isEmpty {
                            onOpenFile(att.uri, att.name, cat)
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: cat.systemImage)
                                .font(.system(size: 11.5, weight: .semibold))
                            Text(att.name)
                                .font(.system(size: 12.5, weight: .semibold))
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .foregroundStyle(cat.pillForeground(isDark: theme.isDark))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(cat.pillBackground(isDark: theme.isDark))
                        )
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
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
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                        if let sec = item.durationSec, sec > 0 {
                            APTStatusPill("\(sec)s", tone: .neutral, isMonospaced: true)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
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
                            .truncationMode(.tail)
                        Spacer()
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 10))
                            .foregroundStyle(theme.textMuted)
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if isExpanded, let bodyText = item.output ?? item.summary ?? item.text, !bodyText.isEmpty {
                    MarkdownMessageView(
                        markdown: bodyText,
                        onOpenFile: onOpenFile,
                        onOpenThread: onOpenThread,
                        onOpenWebURL: onOpenWebURL
                    )
                    .padding(.top, 4)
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
                        HStack(alignment: .top, spacing: 7) {
                            Image(systemName: iconForStepStatus(st.status))
                                .font(.system(size: 12))
                                .foregroundStyle(colorForStepStatus(st.status))
                                .padding(.top, 2)
                            Text(st.title)
                                .font(.system(size: 12.5))
                                .foregroundStyle(theme.textPrimary)
                                .fixedSize(horizontal: false, vertical: true)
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
                    MarkdownMessageView(
                        markdown: taskText,
                        onOpenFile: onOpenFile,
                        onOpenThread: onOpenThread,
                        onOpenWebURL: onOpenWebURL
                    )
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

    private static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoStandard: ISO8601DateFormatter = {
        ISO8601DateFormatter()
    }()

    private static let hourMinuteFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f
    }()

    private func formattedShortTime(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        guard let date = Self.isoWithFractional.date(from: raw) ?? Self.isoStandard.date(from: raw) else {
            return nil
        }
        return Self.hourMinuteFormatter.string(from: date)
    }
}

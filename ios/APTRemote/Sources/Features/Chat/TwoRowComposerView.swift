import SwiftUI

public struct TwoRowComposerView: View {
    @Environment(\.aptTheme) private var theme

    @Binding public var text: String
    @Binding public var selectedSlash: LeadingSlashCommand
    public let branchLabel: String
    public let isControlRole: Bool
    public let lsOnline: Bool
    public let waitingForUserLocked: Bool
    public let isSending: Bool
    public let onSend: () -> Void
    public let onDispatchThread: () -> Void

    public init(
        text: Binding<String>,
        selectedSlash: Binding<LeadingSlashCommand>,
        branchLabel: String,
        isControlRole: Bool,
        lsOnline: Bool,
        waitingForUserLocked: Bool,
        isSending: Bool,
        onSend: @escaping () -> Void,
        onDispatchThread: @escaping () -> Void
    ) {
        self._text = text
        self._selectedSlash = selectedSlash
        self.branchLabel = branchLabel
        self.isControlRole = isControlRole
        self.lsOnline = lsOnline
        self.waitingForUserLocked = waitingForUserLocked
        self.isSending = isSending
        self.onSend = onSend
        self.onDispatchThread = onDispatchThread
    }

    private var sendDisabled: Bool {
        !isControlRole
            || !lsOnline
            || waitingForUserLocked
            || isSending
            || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var placeholderText: String {
        if !isControlRole {
            return "只读观战模式：不支持向总控发送消息"
        }
        if waitingForUserLocked {
            return "总控正在等待桌面端审批（已锁定输入）"
        }
        if !lsOnline {
            return "桌面端 Antigravity 离线（可派发 Codex / Claude 线程）"
        }
        return "向项目总控下达指令…"
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // 第一行：输入区 + 发送按钮
            HStack(alignment: .bottom, spacing: 8) {
                TextField(placeholderText, text: $text, axis: .vertical)
                    .lineLimit(1...5)
                    .font(.system(size: 14))
                    .foregroundStyle(theme.textPrimary)
                    .disabled(!isControlRole || waitingForUserLocked || !lsOnline)
                    .padding(.vertical, 4)

                Button(action: onSend) {
                    ZStack {
                        Circle()
                            .fill(sendDisabled ? theme.elevated : theme.accentSolid)
                            .frame(width: 32, height: 32)
                        if isSending {
                            ProgressView()
                                .scaleEffect(0.7)
                                .tint(.white)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(sendDisabled ? theme.textMuted : Color.white)
                        }
                    }
                }
                .buttonStyle(.plain)
                .disabled(sendDisabled)
            }

            // 第二行：派发入口、斜杠命令胶囊、当前分支托盘
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if isControlRole {
                        Button(action: onDispatchThread) {
                            HStack(spacing: 4) {
                                Image(systemName: "plus.circle.fill")
                                    .font(.system(size: 12))
                                Text("派发线程")
                                    .font(.system(size: 11.5, weight: .semibold))
                            }
                            .foregroundStyle(theme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(theme.accentSoft))
                            .overlay(Capsule().strokeBorder(theme.accent.opacity(0.28), lineWidth: 1))
                        }
                        .buttonStyle(.plain)

                        ForEach([LeadingSlashCommand.goal, .plan, .grillMe]) { cmd in
                            let isActive = selectedSlash == cmd
                            Button {
                                selectedSlash = isActive ? .none : cmd
                            } label: {
                                Text(cmd.badgeLabel)
                                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(isActive ? Color.white : theme.textSecondary)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .background(Capsule().fill(isActive ? theme.accentSolid : theme.elevated))
                                    .overlay(Capsule().strokeBorder(theme.border, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .disabled(waitingForUserLocked || !lsOnline)
                        }
                    }

                    if !branchLabel.isEmpty {
                        APTStatusPill(
                            branchLabel,
                            tone: .neutral,
                            systemImage: "arrow.triangle.branch",
                            isMonospaced: true
                        )
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(theme.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(theme.strongBorder, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(theme.isDark ? 0.35 : 0.08), radius: 14, x: 0, y: 6)
    }
}

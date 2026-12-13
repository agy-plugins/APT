import SwiftUI
import UIKit

public struct DecisionTriageCardView: View {
    @Environment(\.aptTheme) private var theme

    public let item: AggregatedDecisionItem
    public let store: MultiHostStore
    public let onInspectChat: () -> Void

    @State private var isResolving = false
    @State private var errorMessage: String?
    @State private var isCustomReplyPresented = false
    @State private var customReplyText = ""

    public init(
        item: AggregatedDecisionItem,
        store: MultiHostStore,
        onInspectChat: @escaping () -> Void
    ) {
        self.item = item
        self.store = store
        self.onInspectChat = onInspectChat
    }

    public static func isOptionEnabled(_ opt: DecisionOptionDTO, decision: RemoteDecisionDTO) -> Bool {
        opt.executable && (!opt.requiresLsOnline || decision.lsOnline)
    }

    private var decision: RemoteDecisionDTO { item.decision }

    private var badgeLabel: String {
        if decision.source == "auto" {
            switch decision.autoKind {
            case "worktree_merge_ready": return "待合入"
            case "worktree_archive_ready": return "待验收归档"
            case "watchdog_stalled": return "看门狗告警"
            default: return "自动待决策"
            }
        }
        return decision.id
    }

    public var body: some View {
        APTSectionCard(borderColor: theme.warn.opacity(0.32)) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    APTStatusPill(badgeLabel, tone: .warn, systemImage: "exclamationmark.circle.fill", isMonospaced: true)
                    APTStatusPill(item.hostName, tone: .neutral)
                    Text(decision.projectName)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                        .lineLimit(1)
                    Spacer()
                    Button {
                        onInspectChat()
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.textMuted)
                    }
                    .buttonStyle(.plain)
                }

                Text(decision.title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)

                if !decision.summary.isEmpty {
                    Text(decision.summary)
                        .font(.system(size: 12.5))
                        .foregroundStyle(theme.textSecondary)
                        .lineLimit(4)
                }

                if let branch = decision.branch, !branch.isEmpty {
                    HStack(spacing: 6) {
                        APTStatusPill(branch, tone: .accent, systemImage: "arrow.triangle.branch", isMonospaced: true)
                        if let ahead = decision.aheadCount, ahead > 0 {
                            APTStatusPill("+\(ahead) commit", tone: .ok, isMonospaced: true)
                        }
                        if let localId = decision.threadLocalId, !localId.isEmpty {
                            APTStatusPill(localId, tone: .neutral, isMonospaced: true)
                        }
                    }
                }

                if item.hostRole == .readonly || !decision.canMutate {
                    HStack(spacing: 6) {
                        Image(systemName: "eye")
                            .font(.system(size: 11))
                        Text("只读观战令牌：仅支持浏览待决策内容")
                            .font(.system(size: 11.5))
                    }
                    .foregroundStyle(theme.textMuted)
                } else {
                    HStack(spacing: 8) {
                        ForEach(Array(decision.options.prefix(3))) { opt in
                            let isDisabled = !Self.isOptionEnabled(opt, decision: decision)
                            Button {
                                Task { await triggerResolve(option: opt, customMessage: nil) }
                            } label: {
                                Text(opt.label)
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .lineLimit(1)
                                    .padding(.horizontal, 11)
                                    .padding(.vertical, 7)
                                    .background(
                                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                                            .fill(optionFill(opt, disabled: isDisabled))
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                                            .strokeBorder(theme.border, lineWidth: 1)
                                    )
                                    .foregroundStyle(optionForeground(opt, disabled: isDisabled))
                            }
                            .buttonStyle(.plain)
                            .disabled(isResolving || isDisabled)
                        }

                        if decision.canSendToCoordinator {
                            Button {
                                isCustomReplyPresented = true
                            } label: {
                                Image(systemName: "square.and.pencil")
                                    .font(.system(size: 13, weight: .medium))
                                    .padding(7)
                                    .background(RoundedRectangle(cornerRadius: 9).fill(theme.elevated))
                                    .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(theme.border, lineWidth: 1))
                                    .foregroundStyle(theme.textSecondary)
                            }
                            .buttonStyle(.plain)
                            .disabled(isResolving)
                            .accessibilityLabel("自定义回复")
                        }
                    }

                    if !decision.lsOnline {
                        Text("桌面端 LS 离线：仅保留「忽略 / 归档」本地操作，投递总控选项暂不可用。")
                            .font(.system(size: 11))
                            .foregroundStyle(theme.warn)
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.danger)
                }
            }
        }
        .sheet(isPresented: $isCustomReplyPresented) {
            NavigationStack {
                VStack(alignment: .leading, spacing: 12) {
                    Text("向 \(decision.projectName) 总控发送自定义拍板指令")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                    TextEditor(text: $customReplyText)
                        .font(.system(size: 14))
                        .padding(10)
                        .frame(minHeight: 120)
                        .scrollContentBackground(.hidden)
                        .background(RoundedRectangle(cornerRadius: 12).fill(theme.elevated))
                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(theme.border, lineWidth: 1))
                    Spacer()
                }
                .padding(16)
                .background(theme.canvas.ignoresSafeArea())
                .navigationTitle("自定义决策指令")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("取消") { isCustomReplyPresented = false }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("发送") {
                            let text = customReplyText.trimmingCharacters(in: .whitespacesAndNewlines)
                            isCustomReplyPresented = false
                            Task { await triggerResolve(option: nil, customMessage: text) }
                        }
                        .disabled(customReplyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .presentationDetents([.medium])
        }
    }

    private func optionFill(_ opt: DecisionOptionDTO, disabled: Bool) -> Color {
        if disabled { return theme.elevated.opacity(0.6) }
        if opt.style == "primary" { return theme.accentSolid }
        return theme.elevated
    }

    private func optionForeground(_ opt: DecisionOptionDTO, disabled: Bool) -> Color {
        if disabled { return theme.textMuted }
        if opt.style == "primary" { return Color.white }
        return theme.textPrimary
    }

    private func triggerResolve(option: DecisionOptionDTO?, customMessage: String?) async {
        guard let host = store.hosts.first(where: { $0.id == item.hostId }) else { return }
        isResolving = true
        errorMessage = nil
        defer { isResolving = false }

        let gen = UIImpactFeedbackGenerator(style: .medium)
        gen.impactOccurred()

        do {
            try await store.resolveDecision(host: host, decision: decision, option: option, customMessage: customMessage)
            let okGen = UINotificationFeedbackGenerator()
            okGen.notificationOccurred(.success)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

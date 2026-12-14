import SwiftUI
import UIKit

public enum DecisionPickerSelection: Equatable, Sendable {
    case option(id: String)
    case customReply
}

public struct DecisionTriageCardView: View {
    @Environment(\.aptTheme) private var theme

    public let item: AggregatedDecisionItem
    public let store: MultiHostStore
    public let onInspectChat: () -> Void

    @State private var selection: DecisionPickerSelection?
    @State private var isDropdownExpanded = false
    @State private var customReplyText = ""
    @State private var isResolving = false
    @State private var errorMessage: String?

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

    public static func isCustomReplyEnabled(for decision: RemoteDecisionDTO) -> Bool {
        decision.canMutate && decision.canSendToCoordinator && decision.lsOnline
    }

    public static func defaultSelection(for decision: RemoteDecisionDTO) -> DecisionPickerSelection? {
        if let first = decision.options.first {
            return .option(id: first.id)
        }
        if decision.canSendToCoordinator {
            return .customReply
        }
        return nil
    }

    private var decision: RemoteDecisionDTO { item.decision }

    private var effectiveSelection: DecisionPickerSelection? {
        if let selection {
            if case .option(let id) = selection,
               !decision.options.contains(where: { $0.id == id }) {
                return Self.defaultSelection(for: decision)
            }
            return selection
        }
        return Self.defaultSelection(for: decision)
    }

    private var selectedOption: DecisionOptionDTO? {
        guard case .option(let id) = effectiveSelection else { return nil }
        return decision.options.first(where: { $0.id == id }) ?? decision.options.first
    }

    private var isCustomModeSelected: Bool {
        effectiveSelection == .customReply
    }

    private var triggerDisplayLabel: String {
        if isCustomModeSelected {
            return "✎ 自定义补充指令…"
        }
        if let opt = selectedOption {
            return opt.label
        }
        return "选择决策方案"
    }

    private var isExecuteEnabled: Bool {
        guard item.hostRole == .control, decision.canMutate, !isResolving else { return false }
        if isCustomModeSelected {
            let trimmed = customReplyText.trimmingCharacters(in: .whitespacesAndNewlines)
            return Self.isCustomReplyEnabled(for: decision) && !trimmed.isEmpty
        }
        guard let opt = selectedOption else { return false }
        return Self.isOptionEnabled(opt, decision: decision)
    }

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
        APTSectionCard(cornerRadius: 18, padding: 14, borderColor: theme.warn.opacity(0.32)) {
            VStack(alignment: .leading, spacing: 9) {
                // Header: dec-NNN amber badge + project pill + host name + open chat button
                HStack(spacing: 6) {
                    APTStatusPill(badgeLabel, tone: .warn, systemImage: "exclamationmark.circle.fill", isMonospaced: true)
                    APTStatusPill(decision.projectName, tone: .neutral)
                    Spacer()
                    Text(item.hostName)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(theme.textMuted)
                    Button {
                        onInspectChat()
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                            .font(.system(size: 13.5))
                            .foregroundStyle(theme.textMuted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("前往总控会话")
                }

                Text(decision.title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)

                if !decision.summary.isEmpty {
                    Text(decision.summary)
                        .font(.system(size: 12.5))
                        .foregroundStyle(theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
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
                    planBControls
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .onAppear {
            if selection == nil {
                selection = Self.defaultSelection(for: decision)
            }
        }
    }

    @ViewBuilder
    private var planBControls: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Plan B: Single-row compact dropdown trigger + primary "执行" confirmation button
            HStack(spacing: 8) {
                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                        isDropdownExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 6) {
                        Text(triggerDisplayLabel)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                        Image(systemName: isDropdownExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(theme.textMuted)
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 9.5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(theme.elevated)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(isDropdownExpanded ? theme.accent.opacity(0.45) : theme.strongBorder, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isResolving)
                .accessibilityLabel("选择决策方案")

                Button {
                    Task { await executeCurrentSelection() }
                } label: {
                    HStack(spacing: 4) {
                        if isResolving {
                            ProgressView()
                                .scaleEffect(0.7)
                                .tint(.white)
                        } else {
                            Text(isCustomModeSelected ? "发送" : "执行")
                                .font(.system(size: 13, weight: .semibold))
                        }
                    }
                    .foregroundStyle(isExecuteEnabled ? Color.white : theme.textMuted)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9.5)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(isExecuteEnabled ? theme.accentSolid : theme.elevated)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(isExecuteEnabled ? Color.clear : theme.border, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .disabled(!isExecuteEnabled)
            }

            // Expanded multi-line option panel (never lineLimit(1) truncated!)
            if isDropdownExpanded {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(Array(decision.options.enumerated()), id: \.element.id) { idx, opt in
                        let isSelected = selectedOption?.id == opt.id && !isCustomModeSelected
                        let isEnabled = Self.isOptionEnabled(opt, decision: decision)
                        Button {
                            withAnimation(.spring(response: 0.25, dampingFraction: 0.86)) {
                                selection = .option(id: opt.id)
                                isDropdownExpanded = false
                            }
                        } label: {
                            HStack(alignment: .top, spacing: 8) {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 5) {
                                        Text(opt.label)
                                            .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                                            .foregroundStyle(isEnabled ? (isSelected ? theme.accent : theme.textPrimary) : theme.textMuted)
                                            .multilineTextAlignment(.leading)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }

                                    if idx == 0 && opt.style == "primary" {
                                        Text("推荐方案")
                                            .font(.system(size: 10.5, weight: .semibold))
                                            .foregroundStyle(theme.accent)
                                    } else if !isEnabled {
                                        Text(opt.executable ? "需桌面端 Antigravity LS 在线" : "当前不可执行")
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(theme.warn)
                                    }
                                }

                                Spacer(minLength: 8)

                                if isSelected {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 12, weight: .bold))
                                        .foregroundStyle(theme.accent)
                                        .padding(.top, 2)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8.5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(isSelected ? theme.accentSoft : Color.clear)
                            )
                        }
                        .buttonStyle(.plain)
                    }

                    if decision.canSendToCoordinator {
                        Divider()
                            .background(theme.border)
                            .padding(.vertical, 2)

                        let customEnabled = Self.isCustomReplyEnabled(for: decision)
                        Button {
                            withAnimation(.spring(response: 0.25, dampingFraction: 0.86)) {
                                selection = .customReply
                                isDropdownExpanded = false
                            }
                        } label: {
                            HStack(alignment: .center, spacing: 8) {
                                Image(systemName: "square.and.pencil")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(customEnabled ? theme.accent : theme.textMuted)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("✎ 自定义补充指令…")
                                        .font(.system(size: 13, weight: isCustomModeSelected ? .semibold : .medium))
                                        .foregroundStyle(customEnabled ? (isCustomModeSelected ? theme.accent : theme.textPrimary) : theme.textMuted)
                                    if !decision.lsOnline {
                                        Text("需桌面端 Antigravity LS 在线")
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(theme.warn)
                                    }
                                }
                                Spacer()
                                if isCustomModeSelected {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 12, weight: .bold))
                                        .foregroundStyle(theme.accent)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8.5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(isCustomModeSelected ? theme.accentSoft : Color.clear)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(!customEnabled)
                    }
                }
                .padding(6)
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(theme.card)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(theme.strongBorder, lineWidth: 1)
                )
            }

            // Inline custom reply text bar
            if isCustomModeSelected {
                VStack(alignment: .leading, spacing: 8) {
                    TextField(
                        decision.lsOnline ? "输入向 \(decision.projectName) 总控补充的决策指令…" : "桌面端 LS 离线，自定义补充指令暂不可用",
                        text: $customReplyText,
                        axis: .vertical
                    )
                    .lineLimit(2...5)
                    .font(.system(size: 13.5))
                    .foregroundStyle(theme.textPrimary)
                    .disabled(!Self.isCustomReplyEnabled(for: decision) || isResolving)
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(theme.elevated))
                    .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(theme.border, lineWidth: 1))

                    HStack(spacing: 8) {
                        Button("收起") {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                customReplyText = ""
                                selection = Self.defaultSelection(for: decision)
                                if selection == .customReply {
                                    selection = nil
                                }
                            }
                        }
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(theme.textSecondary)

                        Spacer()

                        Button {
                            Task { await executeCurrentSelection() }
                        } label: {
                            Text("发送补充指令")
                                .font(.system(size: 12.5, weight: .semibold))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6.5)
                                .background(Capsule().fill(isExecuteEnabled ? theme.accentSolid : theme.elevated))
                                .foregroundStyle(isExecuteEnabled ? Color.white : theme.textMuted)
                        }
                        .buttonStyle(.plain)
                        .disabled(!isExecuteEnabled)
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }

            if !decision.lsOnline {
                Text("桌面端 LS 离线：仅保留「忽略 / 归档」本地操作，投递总控与自定义回复已禁用。")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.warn)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func executeCurrentSelection() async {
        if isCustomModeSelected {
            let clean = customReplyText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty, Self.isCustomReplyEnabled(for: decision) else { return }
            let ok = await triggerResolve(option: nil, customMessage: clean)
            if ok {
                withAnimation(.easeInOut(duration: 0.2)) {
                    customReplyText = ""
                    isDropdownExpanded = false
                    selection = Self.defaultSelection(for: decision)
                }
            }
        } else if let opt = selectedOption, Self.isOptionEnabled(opt, decision: decision) {
            let ok = await triggerResolve(option: opt, customMessage: nil)
            if ok {
                withAnimation(.easeInOut(duration: 0.2)) {
                    isDropdownExpanded = false
                }
            }
        }
    }

    @discardableResult
    private func triggerResolve(option: DecisionOptionDTO?, customMessage: String?) async -> Bool {
        guard let host = store.hosts.first(where: { $0.id == item.hostId }) else { return false }
        isResolving = true
        errorMessage = nil
        defer { isResolving = false }

        let gen = UIImpactFeedbackGenerator(style: .medium)
        gen.impactOccurred()

        do {
            try await store.resolveDecision(host: host, decision: decision, option: option, customMessage: customMessage)
            let okGen = UINotificationFeedbackGenerator()
            okGen.notificationOccurred(.success)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }
}

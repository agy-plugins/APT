import Foundation
import Observation
import SwiftUI

public struct OptimisticDeduplicationBaseline: Sendable, Equatable {
    public let lastItemId: String?
    public let itemIds: Set<String>

    public init(lastItemId: String? = nil, itemIds: Set<String> = []) {
        self.lastItemId = lastItemId
        self.itemIds = itemIds
    }
}

@MainActor
public enum ChatOptimisticHelper {
    private static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoStandard: ISO8601DateFormatter = {
        ISO8601DateFormatter()
    }()

    public static func parseISO8601Date(_ raw: String?) -> Date? {
        guard let raw, !raw.isEmpty else { return nil }
        return isoWithFractional.date(from: raw) ?? isoStandard.date(from: raw)
    }

    public static func buildBaseline(from items: [TranscriptItemDTO]) -> OptimisticDeduplicationBaseline {
        OptimisticDeduplicationBaseline(
            lastItemId: items.last?.id,
            itemIds: Set(items.map(\.id))
        )
    }

    public static func realTailSignature(items: [TranscriptItemDTO], totalOrStepCount: Int) -> String {
        guard let last = items.last else {
            return totalOrStepCount > 0 ? "empty|\(totalOrStepCount)" : ""
        }
        let textLen = last.text?.count ?? 0
        let summaryLen = last.summary?.count ?? 0
        let outputLen = last.output?.count ?? 0
        let thinkingLen = last.thinking?.count ?? 0
        let entriesCount = last.entries?.count ?? 0
        let stepsCount = last.steps?.count ?? 0
        let attCount = last.attachments?.count ?? 0
        return "\(last.id)|\(last.kind)|t:\(textLen)|s:\(summaryLen)|o:\(outputLen)|th:\(thinkingLen)|e:\(entriesCount)|st:\(stepsCount)|a:\(attCount)|n:\(items.count)|c:\(totalOrStepCount)"
    }

    public static func tailScrollSignature(
        items: [TranscriptItemDTO],
        totalOrStepCount: Int,
        optimisticMessages: [OptimisticOutgoingMessage],
        isRunning: Bool
    ) -> String {
        let realSig = realTailSignature(items: items, totalOrStepCount: totalOrStepCount)
        let optLast = optimisticMessages.last
        let optId = optLast?.id ?? ""
        let optStatus = optLast?.status.rawValue ?? ""
        let runFlag = isRunning ? 1 : 0
        if realSig.isEmpty && optimisticMessages.isEmpty && runFlag == 0 {
            return ""
        }
        return "\(realSig)#opt:\(optId):\(optStatus):\(optimisticMessages.count)#run:\(runFlag)"
    }

    @discardableResult
    public static func pruneDelivered(
        optimisticMessages: inout [OptimisticOutgoingMessage],
        baselines: inout [String: OptimisticDeduplicationBaseline],
        against newItems: [TranscriptItemDTO],
        isSending: Bool,
        isRunning: Bool,
        now: Date = Date()
    ) -> [OptimisticOutgoingMessage] {
        guard !optimisticMessages.isEmpty else { return [] }
        var removed: [OptimisticOutgoingMessage] = []
        var remaining: [OptimisticOutgoingMessage] = []

        for opt in optimisticMessages {
            let baseline = baselines[opt.id]
            let postBaseline = slicePostBaseline(items: newItems, baseline: baseline)
            if isOptimisticMessageConfirmed(
                opt,
                in: postBaseline,
                isSending: isSending,
                isRunning: isRunning,
                now: now
            ) {
                removed.append(opt)
                baselines.removeValue(forKey: opt.id)
            } else {
                remaining.append(opt)
            }
        }
        if removed.isEmpty == false {
            optimisticMessages = remaining
        }
        return removed
    }

    public static func hasNewExternalContent(
        previousItems: [TranscriptItemDTO],
        newItems: [TranscriptItemDTO],
        removedOptimisticMessages: [OptimisticOutgoingMessage]
    ) -> Bool {
        guard !newItems.isEmpty else { return false }
        if previousItems.isEmpty {
            return newItems.contains { item in
                !matchesAnyRemovedOptimistic(item: item, removed: removedOptimisticMessages)
            }
        }

        let prevBaseline = buildBaseline(from: previousItems)
        let postPrev = slicePostBaseline(items: newItems, baseline: prevBaseline)
        if postPrev.isEmpty {
            if let prevLast = previousItems.last,
               let newLast = newItems.last,
               prevLast.id == newLast.id,
               prevLast != newLast {
                return true
            }
            return false
        }

        return postPrev.contains { item in
            !matchesAnyRemovedOptimistic(item: item, removed: removedOptimisticMessages)
        }
    }

    private static func slicePostBaseline(
        items: [TranscriptItemDTO],
        baseline: OptimisticDeduplicationBaseline?
    ) -> ArraySlice<TranscriptItemDTO> {
        guard let baseline else {
            return items[...]
        }
        if let lastId = baseline.lastItemId,
           let idx = items.lastIndex(where: { $0.id == lastId }) {
            return items[(idx + 1)...]
        }
        if !baseline.itemIds.isEmpty,
           let idx = items.lastIndex(where: { baseline.itemIds.contains($0.id) }) {
            return items[(idx + 1)...]
        }
        return items[...]
    }

    private static func isOptimisticMessageConfirmed(
        _ opt: OptimisticOutgoingMessage,
        in postBaseline: ArraySlice<TranscriptItemDTO>,
        isSending: Bool,
        isRunning: Bool,
        now: Date
    ) -> Bool {
        if postBaseline.contains(where: { matchesOptimisticUserItem($0, optimistic: opt) }) {
            return true
        }
        if opt.status == .deliveredAwaitingFlush {
            let hasFollowUpProgress = postBaseline.contains { item in
                guard item.kind == "assistant"
                    || item.kind == "trace"
                    || item.kind == "task_result"
                    || item.kind == "steps_card"
                    || item.kind == "error" else {
                    return false
                }
                if let itemDate = parseISO8601Date(item.createdAt) {
                    return itemDate >= opt.createdAt.addingTimeInterval(-2.0)
                }
                return item.kind == "assistant"
            }
            if hasFollowUpProgress {
                return true
            }
            if !isSending && !isRunning && now.timeIntervalSince(opt.createdAt) > 90 {
                return true
            }
        }
        return false
    }

    private static func matchesAnyRemovedOptimistic(
        item: TranscriptItemDTO,
        removed: [OptimisticOutgoingMessage]
    ) -> Bool {
        guard item.kind == "user" else { return false }
        return removed.contains { matchesOptimisticUserItem(item, optimistic: $0) }
    }

    private static func matchesOptimisticUserItem(
        _ item: TranscriptItemDTO,
        optimistic: OptimisticOutgoingMessage
    ) -> Bool {
        if item.id == optimistic.id {
            return true
        }
        guard item.kind == "user" else { return false }
        let optNorm = IdempotencyKeyManager.normalizeMessage(optimistic.text)
        let itemNorm = IdempotencyKeyManager.normalizeMessage(item.text ?? "")
        if !optNorm.isEmpty {
            return itemNorm == optNorm
        }
        if !optimistic.attachmentNames.isEmpty, let itemAtts = item.attachments, !itemAtts.isEmpty {
            let optNames = Set(optimistic.attachmentNames.map { $0.lowercased() })
            let itemNames = Set(itemAtts.map { $0.name.lowercased() })
            return !optNames.isDisjoint(with: itemNames) || itemAtts.count == optimistic.attachmentNames.count
        }
        return false
    }
}

@MainActor
public final class ChatAdaptivePollingDriver {
    public static let fastIntervalSeconds: Double = 1.5
    public static let idleIntervalSeconds: Double = 8.0
    public static let postSendBoostWindowSeconds: TimeInterval = 15.0
    public static let maxBackoffSeconds: Double = 30.0

    public var consecutiveFailures: Int = 0
    public var lastSendTimestamp: Date?

    private var activeSleepTask: Task<Void, Never>?
    private var activeSleepToken: UUID?
    private var sleepWokeEarlyForBoost: Bool = false

    public init() {}

    public func pollingIntervalSeconds(
        isRunning: Bool,
        hasOptimisticMessages: Bool,
        now: Date = Date()
    ) -> Double {
        if consecutiveFailures > 0 {
            let exponent = min(4, consecutiveFailures - 1)
            return min(Self.maxBackoffSeconds, 2.0 * pow(2.0, Double(exponent)))
        }
        if isRunning || hasOptimisticMessages {
            return Self.fastIntervalSeconds
        }
        if let lastSend = lastSendTimestamp,
           now.timeIntervalSince(lastSend) < Self.postSendBoostWindowSeconds {
            return Self.fastIntervalSeconds
        }
        return Self.idleIntervalSeconds
    }

    public func noteSendActivity(now: Date = Date()) {
        lastSendTimestamp = now
        interruptSleepForBoost()
    }

    public func interruptSleepForBoost() {
        sleepWokeEarlyForBoost = true
        activeSleepTask?.cancel()
    }

    public func runLoop(
        shouldContinue: @escaping @MainActor () -> Bool,
        intervalProvider: @escaping @MainActor (Date) -> Double,
        nowProvider: @escaping @MainActor () -> Date = { @MainActor in Date() },
        onInitialLoad: @escaping @MainActor () async -> Void,
        onPoll: @escaping @MainActor () async -> Void,
        sleepAction: @escaping @Sendable (TimeInterval) async throws -> Void = { @Sendable seconds in
            try await Task.sleep(for: .seconds(seconds))
        }
    ) async {
        guard shouldContinue() else { return }
        await onInitialLoad()
        while !Task.isCancelled {
            if !shouldContinue() {
                break
            }
            let interval = intervalProvider(nowProvider())
            let wokeEarly = await sleepInterruptibly(seconds: interval, sleepAction: sleepAction)
            if Task.isCancelled || !shouldContinue() {
                break
            }
            if wokeEarly {
                continue
            }
            await onPoll()
        }
    }

    private func sleepInterruptibly(
        seconds: TimeInterval,
        sleepAction: @escaping @Sendable (TimeInterval) async throws -> Void
    ) async -> Bool {
        sleepWokeEarlyForBoost = false
        let token = UUID()
        activeSleepToken = token
        let waiter = Task {
            try await sleepAction(seconds)
        }
        activeSleepTask = waiter
        defer {
            if activeSleepToken == token {
                activeSleepTask = nil
                activeSleepToken = nil
            }
        }
        return await withTaskCancellationHandler {
            do {
                try await waiter.value
                return false
            } catch {
                if Task.isCancelled {
                    return false
                }
                return sleepWokeEarlyForBoost
            }
        } onCancel: {
            waiter.cancel()
        }
    }
}

@MainActor
@Observable
public final class ChatScrollTracker {
    public static let bottomAnchorId = "chat-bottom-anchor"
    public static let nearBottomThreshold: CGFloat = 140

    public private(set) var isNearBottom: Bool = true
    public private(set) var hasUnseenBottomContent: Bool = false
    public private(set) var didPerformInitialScroll: Bool = false

    private var lastProgrammaticScrollAt: Date = .distantPast

    public init() {}

    public var effectiveNearBottom: Bool {
        isNearBottom || Date().timeIntervalSince(lastProgrammaticScrollAt) < 0.45
    }

    public func updateNearBottom(_ nearBottom: Bool) {
        if isNearBottom != nearBottom {
            isNearBottom = nearBottom
        }
        if nearBottom && hasUnseenBottomContent {
            hasUnseenBottomContent = false
        }
    }

    public func forceScrollToBottom(
        proxy: ScrollViewProxy,
        reduceMotion: Bool,
        animated: Bool = true
    ) {
        lastProgrammaticScrollAt = Date()
        isNearBottom = true
        hasUnseenBottomContent = false
        didPerformInitialScroll = true
        scrollToAnchor(proxy: proxy, reduceMotion: reduceMotion, animated: animated)
        Task { @MainActor in
            await Task.yield()
            scrollToAnchor(proxy: proxy, reduceMotion: reduceMotion, animated: animated)
        }
    }

    public func handleTailSignatureChange(
        hasContent: Bool,
        proxy: ScrollViewProxy,
        reduceMotion: Bool
    ) {
        guard hasContent else { return }
        if !didPerformInitialScroll {
            forceScrollToBottom(proxy: proxy, reduceMotion: reduceMotion, animated: false)
            return
        }
        if effectiveNearBottom {
            lastProgrammaticScrollAt = Date()
            scrollToAnchor(proxy: proxy, reduceMotion: reduceMotion, animated: true)
        }
    }

    public func handleIncomingContentNotice() {
        guard didPerformInitialScroll else { return }
        if !effectiveNearBottom {
            hasUnseenBottomContent = true
        }
    }

    private func scrollToAnchor(proxy: ScrollViewProxy, reduceMotion: Bool, animated: Bool) {
        if animated && !reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) {
                proxy.scrollTo(Self.bottomAnchorId, anchor: .bottom)
            }
        } else {
            proxy.scrollTo(Self.bottomAnchorId, anchor: .bottom)
        }
    }
}

@MainActor
public struct ChatBottomAnchorView: View {
    public let tracker: ChatScrollTracker

    public init(tracker: ChatScrollTracker) {
        self.tracker = tracker
    }

    public var body: some View {
        anchorContent
            .frame(height: 1)
            .id(ChatScrollTracker.bottomAnchorId)
    }

    @ViewBuilder
    private var anchorContent: some View {
        if #available(iOS 18.0, *) {
            Color.clear
        } else {
            Color.clear
                .onAppear {
                    tracker.updateNearBottom(true)
                }
                .onDisappear {
                    tracker.updateNearBottom(false)
                }
        }
    }
}

@MainActor
public struct ChatScrollGeometryTrackerModifier: ViewModifier {
    public let tracker: ChatScrollTracker

    public init(tracker: ChatScrollTracker) {
        self.tracker = tracker
    }

    @ViewBuilder
    public func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: Bool.self) { geo in
                let distanceFromBottom = geo.contentSize.height - (geo.contentOffset.y + geo.containerSize.height)
                return distanceFromBottom <= ChatScrollTracker.nearBottomThreshold
            } action: { _, nearBottom in
                tracker.updateNearBottom(nearBottom)
            }
        } else {
            content
        }
    }
}

@MainActor
public struct OptimisticUserBubbleRow: View {
    @Environment(\.aptTheme) private var theme

    public let message: OptimisticOutgoingMessage

    public init(message: OptimisticOutgoingMessage) {
        self.message = message
    }

    public var body: some View {
        HStack {
            Spacer(minLength: 36)
            VStack(alignment: .trailing, spacing: 6) {
                if !message.attachmentNames.isEmpty {
                    VStack(alignment: .trailing, spacing: 4) {
                        ForEach(Array(message.attachmentNames.enumerated()), id: \.offset) { _, name in
                            HStack(spacing: 5) {
                                Image(systemName: "paperclip")
                                    .font(.system(size: 11, weight: .semibold))
                                Text(name)
                                    .font(.system(size: 12, weight: .semibold))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(theme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .fill(theme.accentSoft)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .strokeBorder(theme.accent.opacity(0.28), lineWidth: 1)
                            )
                        }
                    }
                }

                if !message.text.isEmpty {
                    Text(message.text)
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

                HStack(spacing: 5) {
                    if message.status == .sending {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(theme.textMuted)
                        Text("正在发送…")
                    } else {
                        Image(systemName: "checkmark")
                            .font(.system(size: 9.5, weight: .semibold))
                        Text("已送达 / 同步中")
                    }
                }
                .font(.system(size: 11))
                .foregroundStyle(theme.textMuted)
                .padding(.trailing, 4)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

@MainActor
public struct LiveThinkingStatusCard: View {
    @Environment(\.aptTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let roleLabel: String
    public let liveState: CoordinatorLiveDTO
    public let activeActivity: String
    public let optimisticMessages: [OptimisticOutgoingMessage]
    public let startedAt: Date

    public init(
        roleLabel: String = "总控",
        liveState: CoordinatorLiveDTO,
        activeActivity: String = "",
        optimisticMessages: [OptimisticOutgoingMessage] = [],
        startedAt: Date
    ) {
        self.roleLabel = roleLabel
        self.liveState = liveState
        self.activeActivity = activeActivity
        self.optimisticMessages = optimisticMessages
        self.startedAt = startedAt
    }

    public static func formatElapsedSeconds(_ seconds: Int) -> String {
        "\(max(0, seconds))s"
    }

    public static func resolveStatusMessage(
        roleLabel: String,
        liveState: CoordinatorLiveDTO,
        activeActivity: String,
        optimisticMessages: [OptimisticOutgoingMessage]
    ) -> String {
        if optimisticMessages.contains(where: { $0.status == .sending }) {
            return "正在发送指令…"
        }

        let tool = liveState.activeToolLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !tool.isEmpty {
            let lowerTool = tool.lowercased()
            if lowerTool.contains("checkpoint") || lowerTool.contains("compaction") || lowerTool.contains("compact") {
                return "正在整理上下文…"
            }
            return "正在执行 \(tool)"
        }

        let stepTitle = liveState.currentStepTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !stepTitle.isEmpty {
            let lowerStep = stepTitle.lowercased()
            if lowerStep.contains("checkpoint") || lowerStep.contains("compaction") || stepTitle.contains("整理上下文") {
                return "正在整理上下文…"
            }
            return stepTitle
        }

        let activity = activeActivity.trimmingCharacters(in: .whitespacesAndNewlines)
        if !activity.isEmpty {
            let lowerAct = activity.lowercased()
            if lowerAct.contains("checkpoint") || lowerAct.contains("compaction") || activity.contains("整理上下文") {
                return "正在整理上下文…"
            }
            return activity
        }

        if !liveState.isRunning && optimisticMessages.contains(where: { $0.status == .deliveredAwaitingFlush }) {
            return "指令已送达，等待\(roleLabel)响应…"
        }

        return "\(roleLabel)正在思考…"
    }

    public static func resolveDetailSubtitle(
        liveState: CoordinatorLiveDTO,
        activeActivity: String,
        primaryMessage: String
    ) -> String? {
        if let done = liveState.stepsDone, let total = liveState.stepsTotal, total > 0 {
            let stepTitle = liveState.currentStepTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !stepTitle.isEmpty && stepTitle != primaryMessage {
                return "步骤 \(done)/\(total)：\(stepTitle)"
            }
            return "步骤 \(done)/\(total)"
        }
        let stepTitle = liveState.currentStepTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !stepTitle.isEmpty && stepTitle != primaryMessage {
            return stepTitle
        }
        let activity = activeActivity.trimmingCharacters(in: .whitespacesAndNewlines)
        if !activity.isEmpty && activity != primaryMessage {
            return activity
        }
        return nil
    }

    public var body: some View {
        let primaryMessage = Self.resolveStatusMessage(
            roleLabel: roleLabel,
            liveState: liveState,
            activeActivity: activeActivity,
            optimisticMessages: optimisticMessages
        )
        let detailSubtitle = Self.resolveDetailSubtitle(
            liveState: liveState,
            activeActivity: activeActivity,
            primaryMessage: primaryMessage
        )

        HStack(spacing: 10) {
            LivePulseDot(color: theme.accent, isAnimating: !reduceMotion, size: 6)
                .frame(width: 18, height: 18)

            VStack(alignment: .leading, spacing: 2) {
                Text(primaryMessage)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)
                    .lineLimit(2)

                if let detailSubtitle {
                    Text(detailSubtitle)
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.textSecondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            LiveThinkingElapsedText(startedAt: startedAt)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(theme.card.opacity(theme.isDark ? 0.52 : 0.72))
        )
        .aptLiquidGlassRoundedRect(
            cornerRadius: 18,
            fallbackFill: theme.card,
            fallbackBorder: theme.accent.opacity(0.32)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(theme.accent.opacity(theme.isDark ? 0.28 : 0.22), lineWidth: 0.75)
        )
        .shadow(
            color: theme.isDark ? Color.black.opacity(0.24) : Color.black.opacity(0.06),
            radius: 10,
            x: 0,
            y: 3
        )
        .accessibilityElement(children: .combine)
    }
}

/// 严格隔离每秒高频 `TimelineView` 跳动到最末梢秒数文本，杜绝上层 `LazyVStack` 与玻璃容器每秒重算
@MainActor
private struct LiveThinkingElapsedText: View {
    @Environment(\.aptTheme) private var theme
    let startedAt: Date

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1.0)) { context in
            let elapsed = max(0, Int(context.date.timeIntervalSince(startedAt)))
            Text(LiveThinkingStatusCard.formatElapsedSeconds(elapsed))
                .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(theme.textSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 3.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(theme.elevated)
                )
        }
    }
}

@MainActor
public struct NewMessagesScrollPill: View {
    @Environment(\.aptTheme) private var theme

    public let onTap: () -> Void

    public init(onTap: @escaping () -> Void) {
        self.onTap = onTap
    }

    public var body: some View {
        Button(action: onTap) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.down")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(theme.accent)
                Text("新消息")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)
            }
            .padding(.horizontal, 14)
            .frame(minWidth: 44, minHeight: 44)
            .background(
                Capsule(style: .continuous)
                    .fill(theme.card.opacity(theme.isDark ? 0.56 : 0.74))
            )
            .aptLiquidGlassCapsule(
                fallbackFill: theme.card,
                fallbackBorder: theme.accent.opacity(0.42),
                interactive: true
            )
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(theme.accent.opacity(theme.isDark ? 0.36 : 0.28), lineWidth: 0.75)
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .shadow(
            color: Color.black.opacity(theme.isDark ? 0.28 : 0.10),
            radius: 10,
            x: 0,
            y: 3
        )
        .accessibilityLabel("回到底部查看新消息")
    }
}

@MainActor
public struct NewMessagesScrollPillHost: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let tracker: ChatScrollTracker
    public let proxy: ScrollViewProxy

    public init(tracker: ChatScrollTracker, proxy: ScrollViewProxy) {
        self.tracker = tracker
        self.proxy = proxy
    }

    public var body: some View {
        Group {
            if tracker.hasUnseenBottomContent {
                NewMessagesScrollPill {
                    tracker.forceScrollToBottom(proxy: proxy, reduceMotion: reduceMotion, animated: true)
                }
                .transition(
                    reduceMotion
                        ? .opacity
                        : .opacity.combined(with: .scale(scale: 0.92, anchor: .bottom))
                )
            }
        }
        .padding(.bottom, 10)
        .animation(
            reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.28, dampingFraction: 0.86),
            value: tracker.hasUnseenBottomContent
        )
    }
}

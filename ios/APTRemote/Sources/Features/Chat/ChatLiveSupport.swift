import Foundation
import Observation
import SwiftUI
import UIKit

public struct OptimisticDeduplicationBaseline: Sendable, Equatable {
    public let lastItemId: String?
    public let itemIds: Set<String>
    public let wasRunningAtSend: Bool

    public init(
        lastItemId: String? = nil,
        itemIds: Set<String> = [],
        wasRunningAtSend: Bool = false
    ) {
        self.lastItemId = lastItemId
        self.itemIds = itemIds
        self.wasRunningAtSend = wasRunningAtSend
    }
}

public struct ChatScrollGeometryMetrics: Equatable, Sendable {
    public let isNearBottom: Bool
    public let isBeyondSuppressZone: Bool
    public let viewportHeightBucket: Int

    public init(
        isNearBottom: Bool,
        isBeyondSuppressZone: Bool = false,
        viewportHeightBucket: Int
    ) {
        self.isNearBottom = isNearBottom
        self.isBeyondSuppressZone = isBeyondSuppressZone
        self.viewportHeightBucket = viewportHeightBucket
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

    public static func buildBaseline(
        from items: [TranscriptItemDTO],
        wasRunningAtSend: Bool = false
    ) -> OptimisticDeduplicationBaseline {
        OptimisticDeduplicationBaseline(
            lastItemId: items.last?.id,
            itemIds: Set(items.map(\.id)),
            wasRunningAtSend: wasRunningAtSend
        )
    }

    public static func realTailSignature(items: [TranscriptItemDTO], totalOrStepCount: Int) -> String {
        guard let last = items.last else {
            return totalOrStepCount > 0 ? "empty|\(totalOrStepCount)" : ""
        }
        let textLen = last.text?.utf8.count ?? 0
        let summaryLen = last.summary?.utf8.count ?? 0
        let outputLen = last.output?.utf8.count ?? 0
        let thinkingLen = last.thinking?.utf8.count ?? 0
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
        var ephemeralConsumed = Set<String>()
        return pruneDelivered(
            optimisticMessages: &optimisticMessages,
            baselines: &baselines,
            consumedServerIds: &ephemeralConsumed,
            against: newItems,
            isSending: isSending,
            isRunning: isRunning,
            now: now
        )
    }

    @discardableResult
    public static func pruneDelivered(
        optimisticMessages: inout [OptimisticOutgoingMessage],
        baselines: inout [String: OptimisticDeduplicationBaseline],
        consumedServerIds: inout Set<String>,
        against newItems: [TranscriptItemDTO],
        isSending: Bool,
        isRunning: Bool,
        now: Date = Date()
    ) -> [OptimisticOutgoingMessage] {
        guard !optimisticMessages.isEmpty else { return [] }
        var removed: [OptimisticOutgoingMessage] = []
        var remaining: [OptimisticOutgoingMessage] = []

        for (index, opt) in optimisticMessages.enumerated() {
            let baseline = baselines[opt.id]
            let postBaseline = slicePostBaseline(items: newItems, baseline: baseline)

            if let matchedItem = postBaseline.first(where: {
                !consumedServerIds.contains($0.id) && matchesOptimisticUserItem($0, optimistic: opt)
            }) {
                consumedServerIds.insert(matchedItem.id)
                removed.append(opt)
                baselines.removeValue(forKey: opt.id)
                continue
            }

            // 仅对本轮入口队列原始第 0 项（index == 0）启用因果兜底，避免第 0 项移出后令第 1 项在同轮误触发兜底
            if index == 0, isHeadFollowUpConfirmed(
                opt,
                baseline: baseline,
                in: postBaseline,
                consumedServerIds: consumedServerIds,
                isSending: isSending,
                isRunning: isRunning,
                now: now
            ) {
                removed.append(opt)
                baselines.removeValue(forKey: opt.id)
                continue
            }

            remaining.append(opt)
        }

        if !removed.isEmpty {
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
        var remainingRemoved = removedOptimisticMessages

        if previousItems.isEmpty {
            return containsUnmatchedExternalItem(in: newItems[...], remainingRemoved: &remainingRemoved)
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

        return containsUnmatchedExternalItem(in: postPrev, remainingRemoved: &remainingRemoved)
    }

    private static func containsUnmatchedExternalItem(
        in slice: ArraySlice<TranscriptItemDTO>,
        remainingRemoved: inout [OptimisticOutgoingMessage]
    ) -> Bool {
        for item in slice {
            if let matchIdx = remainingRemoved.firstIndex(where: { matchesOptimisticUserItem(item, optimistic: $0) }) {
                remainingRemoved.remove(at: matchIdx)
                continue
            }
            return true
        }
        return false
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

    private static func isHeadFollowUpConfirmed(
        _ opt: OptimisticOutgoingMessage,
        baseline: OptimisticDeduplicationBaseline?,
        in postBaseline: ArraySlice<TranscriptItemDTO>,
        consumedServerIds: Set<String>,
        isSending: Bool,
        isRunning: Bool,
        now: Date
    ) -> Bool {
        guard opt.status == .deliveredAwaitingFlush else { return false }

        // 纯本地因果判定（零跨端绝对时间戳比较）：
        // 1) 发送时刻处于空闲态（!wasRunningAtSend），因此基线之后新增步骤只能源于本条指令；
        // 2) postBaseline 中不含任何 user 项（避免前序已消费或其他端发言抢占进展归属）。
        let wasIdleAtSend = !(baseline?.wasRunningAtSend ?? false)
        let hasNoUserItemPostBaseline = !postBaseline.contains { $0.kind == "user" }
        if wasIdleAtSend && hasNoUserItemPostBaseline {
            let hasFollowUpProgress = postBaseline.contains { item in
                guard !consumedServerIds.contains(item.id) else { return false }
                return item.kind == "assistant"
                    || item.kind == "trace"
                    || item.kind == "task_result"
                    || item.kind == "steps_card"
                    || item.kind == "error"
            }
            if hasFollowUpProgress {
                return true
            }
        }

        // 纯客户端本地时钟兜底（仅比较客户端自身 Date()，不涉及宿主机时间戳）
        if !isSending && !isRunning && now.timeIntervalSince(opt.createdAt) > 90 {
            return true
        }
        return false
    }

    public static func matchesOptimisticUserItem(
        _ item: TranscriptItemDTO,
        optimistic: OptimisticOutgoingMessage
    ) -> Bool {
        if item.id == optimistic.id || item.id == "pending-\(optimistic.id)" {
            return true
        }
        guard item.kind == "user" else { return false }

        let optNorm = IdempotencyKeyManager.normalizeMessage(optimistic.text)
        let itemNorm = IdempotencyKeyManager.normalizeMessage(item.text ?? "")

        if !optNorm.isEmpty {
            if itemNorm == optNorm {
                return true
            }
            // 对齐后端 api-v1.mjs 对文本/工作区附件的内联格式：[Attached File: ...] / [Attached Workspace File: ...]
            if !optimistic.attachmentNames.isEmpty {
                let hasTextAttachmentPrefix = itemNorm.hasPrefix("\(optNorm)\n\n[Attached File:")
                let hasWorkspacePrefix = itemNorm.hasPrefix("\(optNorm)\n\n[Attached Workspace File:")
                if hasTextAttachmentPrefix || hasWorkspacePrefix {
                    return containsAnyAttachmentName(optimistic.attachmentNames, in: itemNorm)
                }
            }
            return false
        }

        // 仅附件空文本消息
        guard !optimistic.attachmentNames.isEmpty else { return false }
        if let itemAtts = item.attachments, !itemAtts.isEmpty {
            let optNames = Set(optimistic.attachmentNames.map { $0.lowercased() })
            let itemNames = Set(itemAtts.map { $0.name.lowercased() })
            if !optNames.isDisjoint(with: itemNames) {
                return true
            }
            if itemNorm.isEmpty && itemAtts.count == optimistic.attachmentNames.count {
                return true
            }
        }
        if itemNorm.hasPrefix("[Attached File:") || itemNorm.hasPrefix("[Attached Workspace File:") {
            return containsAnyAttachmentName(optimistic.attachmentNames, in: itemNorm)
        }
        return false
    }

    private static func containsAnyAttachmentName(_ names: [String], in text: String) -> Bool {
        names.contains { name in
            let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty else { return false }
            return text.localizedCaseInsensitiveContains("[Attached File: \(clean)")
                || text.localizedCaseInsensitiveContains("[Attached Workspace File: \(clean)")
                || text.localizedCaseInsensitiveContains(clean)
        }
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

    private var activeSleepTask: Task<Void, Error>?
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

    public func resetForReauth() {
        consecutiveFailures = 0
        lastSendTimestamp = nil
        activeSleepTask?.cancel()
        activeSleepTask = nil
        activeSleepToken = nil
        sleepWokeEarlyForBoost = false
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
        let waiter = Task<Void, Error> {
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
    public static let keyboardShrinkThreshold: CGFloat = 48
    public static let suppressZoneDistanceThreshold: CGFloat = nearBottomThreshold + keyboardShrinkThreshold

    public private(set) var isNearBottom: Bool = true
    public private(set) var hasUnseenBottomContent: Bool = false
    public private(set) var didPerformInitialScroll: Bool = false

    private var lastProgrammaticScrollAt: Date = .distantPast
    private var referenceViewportHeightBucket: Int?

    public init() {}

    public var effectiveNearBottom: Bool {
        isNearBottom || Date().timeIntervalSince(lastProgrammaticScrollAt) < 0.45
    }

    public static func distanceFromBottom(
        contentHeight: CGFloat,
        containerHeight: CGFloat,
        contentOffsetY: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat
    ) -> CGFloat {
        let maxOffsetY = max(-topInset, contentHeight + bottomInset - containerHeight)
        return max(0, maxOffsetY - contentOffsetY)
    }

    public static func isNearBottom(
        contentHeight: CGFloat,
        containerHeight: CGFloat,
        contentOffsetY: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat
    ) -> Bool {
        distanceFromBottom(
            contentHeight: contentHeight,
            containerHeight: containerHeight,
            contentOffsetY: contentOffsetY,
            topInset: topInset,
            bottomInset: bottomInset
        ) <= nearBottomThreshold
    }

    public static func isBeyondSuppressZone(
        contentHeight: CGFloat,
        containerHeight: CGFloat,
        contentOffsetY: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat
    ) -> Bool {
        distanceFromBottom(
            contentHeight: contentHeight,
            containerHeight: containerHeight,
            contentOffsetY: contentOffsetY,
            topInset: topInset,
            bottomInset: bottomInset
        ) > suppressZoneDistanceThreshold
    }

    public static func visibleViewportHeight(
        containerHeight: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat
    ) -> CGFloat {
        max(0, containerHeight - topInset - bottomInset)
    }

    public func updateNearBottom(_ nearBottom: Bool) {
        if isNearBottom != nearBottom {
            isNearBottom = nearBottom
        }
        if nearBottom && hasUnseenBottomContent {
            hasUnseenBottomContent = false
        }
    }

    public func reanchorOnViewportShrink(proxy: ScrollViewProxy, reduceMotion: Bool) {
        guard isNearBottom else { return }
        lastProgrammaticScrollAt = Date()
        hasUnseenBottomContent = false
        scrollToAnchor(proxy: proxy, reduceMotion: reduceMotion, animated: true)
    }

    public func processScrollGeometry(
        oldMetrics: ChatScrollGeometryMetrics,
        newMetrics: ChatScrollGeometryMetrics,
        onReanchor: () -> Void
    ) {
        let refHeight = referenceViewportHeightBucket ?? oldMetrics.viewportHeightBucket
        let newHeight = newMetrics.viewportHeightBucket

        if newHeight > refHeight || newHeight >= oldMetrics.viewportHeightBucket {
            referenceViewportHeightBucket = newHeight
            updateNearBottom(newMetrics.isNearBottom)
            return
        }

        if isNearBottom {
            let cumulativeShrink = CGFloat(refHeight - newHeight)
            if cumulativeShrink > Self.keyboardShrinkThreshold {
                referenceViewportHeightBucket = newHeight
                onReanchor()
            } else if newMetrics.isBeyondSuppressZone {
                // 在 <= 48pt 小幅收缩区间内，距底已超出 140 + 48 = 188pt 说明用户主动上滑脱离抑制区，必须解除锁定
                referenceViewportHeightBucket = newHeight
                updateNearBottom(false)
            } else {
                // 软键盘平滑动画期间单帧收缩通常仅 8~25pt，抑制因 bottomInset 增大引起的瞬时 false 误写，
                // 保留参考高度以累计总收缩量，超过 48pt 时触发吸底重锚。
                referenceViewportHeightBucket = refHeight
                if hasUnseenBottomContent {
                    hasUnseenBottomContent = false
                }
            }
        } else {
            referenceViewportHeightBucket = newHeight
            updateNearBottom(newMetrics.isNearBottom)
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let tracker: ChatScrollTracker
    public let proxy: ScrollViewProxy

    public init(tracker: ChatScrollTracker, proxy: ScrollViewProxy) {
        self.tracker = tracker
        self.proxy = proxy
    }

    @ViewBuilder
    public func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: ChatScrollGeometryMetrics.self) { geo in
                let distance = ChatScrollTracker.distanceFromBottom(
                    contentHeight: geo.contentSize.height,
                    containerHeight: geo.containerSize.height,
                    contentOffsetY: geo.contentOffset.y,
                    topInset: geo.contentInsets.top,
                    bottomInset: geo.contentInsets.bottom
                )
                let visibleHeight = ChatScrollTracker.visibleViewportHeight(
                    containerHeight: geo.containerSize.height,
                    topInset: geo.contentInsets.top,
                    bottomInset: geo.contentInsets.bottom
                )
                return ChatScrollGeometryMetrics(
                    isNearBottom: distance <= ChatScrollTracker.nearBottomThreshold,
                    isBeyondSuppressZone: distance > ChatScrollTracker.suppressZoneDistanceThreshold,
                    viewportHeightBucket: Int(visibleHeight.rounded())
                )
            } action: { oldMetrics, newMetrics in
                tracker.processScrollGeometry(oldMetrics: oldMetrics, newMetrics: newMetrics) {
                    tracker.reanchorOnViewportShrink(proxy: proxy, reduceMotion: reduceMotion)
                }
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
                if !message.attachments.isEmpty {
                    VStack(alignment: .trailing, spacing: 6) {
                        ForEach(message.attachments) { att in
                            attachmentPreviewView(att)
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
                        Text("已送达")
                    }
                }
                .font(.system(size: 11))
                .foregroundStyle(theme.textMuted)
                .padding(.trailing, 4)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func attachmentPreviewView(_ att: OptimisticAttachmentPreview) -> some View {
        if att.category == .image, let imgData = att.previewImageData, !imgData.isEmpty {
            CachedLocalThumbnailView(cacheKey: att.cacheKey, imageData: imgData)
                .frame(maxWidth: 240, maxHeight: 180)
                .clipped()
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(theme.border, lineWidth: 0.75)
                )
        } else {
            // 1:1 对齐 TranscriptRowView.messageAttachmentsView 胶囊几何与配色，确保落盘替换零跳变
            HStack(spacing: 6) {
                Image(systemName: att.category.systemImage)
                    .font(.system(size: 11.5, weight: .semibold))
                Text(att.name)
                    .font(.system(size: 12.5, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(att.category.pillForeground(isDark: theme.isDark))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(att.category.pillBackground(isDark: theme.isDark))
            )
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
    }
}

@MainActor
public struct CachedLocalThumbnailView: View {
    @Environment(\.aptTheme) private var theme

    public let cacheKey: String
    public let imageData: Data?

    @State private var loadedImage: UIImage?
    @State private var loadedCacheKey: String = ""
    @State private var didAttemptDecode: Bool = false

    public init(cacheKey: String, imageData: Data?) {
        self.cacheKey = cacheKey
        self.imageData = imageData
    }

    public var body: some View {
        let stateMatch = (loadedCacheKey == cacheKey) ? loadedImage : nil
        let failedMatch = (loadedCacheKey == cacheKey) && didAttemptDecode && stateMatch == nil

        Group {
            if let uiImg = LocalThumbnailCache.shared.cachedImage(forKey: cacheKey) ?? stateMatch {
                Image(uiImage: uiImg)
                    .resizable()
                    .scaledToFill()
            } else {
                ZStack {
                    theme.shell
                    if failedMatch {
                        Image(systemName: "photo")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(theme.textMuted)
                    } else {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(theme.textMuted)
                    }
                }
                .frame(minWidth: 54, minHeight: 54)
            }
        }
        .task(id: cacheKey) {
            if let cached = LocalThumbnailCache.shared.cachedImage(forKey: cacheKey) {
                loadedImage = cached
                loadedCacheKey = cacheKey
                didAttemptDecode = true
                return
            }
            guard let imageData, !imageData.isEmpty else {
                loadedImage = nil
                loadedCacheKey = cacheKey
                didAttemptDecode = true
                return
            }
            let downsampledData = await Task.detached(priority: .userInitiated) {
                AttachmentPayloadBuilder.makeThumbnailData(from: imageData) ?? imageData
            }.value
            guard !Task.isCancelled else { return }
            loadedImage = LocalThumbnailCache.shared.image(forKey: cacheKey, fallbackData: downsampledData)
            loadedCacheKey = cacheKey
            didAttemptDecode = true
        }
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

    private static func isCompactionMarker(_ text: String) -> Bool {
        let lower = text.lowercased()
        return lower.contains("checkpoint")
            || lower.contains("compaction")
            || lower.contains("compact")
            || text.contains("整理上下文")
    }

    private static func sanitizeStatusText(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        return isCompactionMarker(trimmed) ? "正在整理上下文…" : trimmed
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
            return isCompactionMarker(tool) ? "正在整理上下文…" : "正在执行 \(tool)"
        }

        let stepTitle = sanitizeStatusText(liveState.currentStepTitle ?? "")
        if !stepTitle.isEmpty {
            return stepTitle
        }

        if !liveState.isRunning && optimisticMessages.contains(where: { $0.status == .deliveredAwaitingFlush }) {
            return "指令已送达，等待\(roleLabel)响应…"
        }

        let activity = sanitizeStatusText(activeActivity)
        if !activity.isEmpty {
            return activity
        }

        return "\(roleLabel)正在思考…"
    }

    public static func resolveDetailSubtitle(
        liveState: CoordinatorLiveDTO,
        activeActivity: String,
        primaryMessage: String
    ) -> String? {
        let rawTool = liveState.activeToolLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawStep = sanitizeStatusText(liveState.currentStepTitle ?? "")
        let isAwaitingDeliveryIdle = !liveState.isRunning && primaryMessage.hasPrefix("指令已送达")

        func isRedundant(_ candidate: String) -> Bool {
            guard !candidate.isEmpty else { return true }
            if candidate == primaryMessage { return true }
            if !rawTool.isEmpty && candidate.caseInsensitiveCompare(rawTool) == .orderedSame { return true }
            return false
        }

        if let done = liveState.stepsDone, let total = liveState.stepsTotal, total > 0 {
            if !isRedundant(rawStep) {
                return "步骤 \(done)/\(total)：\(rawStep)"
            }
            return "步骤 \(done)/\(total)"
        }
        if !isRedundant(rawStep) {
            return rawStep
        }
        guard !isAwaitingDeliveryIdle else { return nil }
        let activity = sanitizeStatusText(activeActivity)
        if !isRedundant(activity) {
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
            .frame(maxWidth: .infinity, alignment: .leading)

            LiveThinkingElapsedText(startedAt: startedAt)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        // 严格遵循 iOS 26 HIG：ScrollView 内容流内使用哑光语义表面，绝不触发 Glass-on-Glass
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(theme.shell)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(theme.accent.opacity(theme.isDark ? 0.24 : 0.18), lineWidth: 0.75)
        )
        .shadow(
            color: theme.isDark ? Color.clear : Color.black.opacity(0.035),
            radius: 10,
            x: 0,
            y: 3
        )
        .accessibilityElement(children: .combine)
    }
}

/// 严格隔离每秒高频 `TimelineView` 跳动到最末梢秒数文本，杜绝上层 `LazyVStack` 与卡片重算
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
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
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

    public static let darkBackingAlpha: Double = 0.88
    public static let lightBackingAlpha: Double = 0.90

    public let onTap: () -> Void

    public init(onTap: @escaping () -> Void) {
        self.onTap = onTap
    }

    public var body: some View {
        let backingAlpha = theme.isDark ? Self.darkBackingAlpha : Self.lightBackingAlpha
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
                    .fill(theme.card.opacity(backingAlpha))
            )
            .aptLiquidGlassCapsule(
                fallbackFill: theme.card,
                fallbackBorder: theme.accent.opacity(theme.isDark ? 0.36 : 0.28),
                interactive: true
            )
            .modifier(NewMessagesPillGlassBorderModifier(
                borderColor: theme.accent.opacity(theme.isDark ? 0.36 : 0.28)
            ))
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

private struct NewMessagesPillGlassBorderModifier: ViewModifier {
    let borderColor: Color

    @ViewBuilder
    func body(content: Content) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            content.overlay(
                Capsule(style: .continuous)
                    .strokeBorder(borderColor, lineWidth: 0.75)
            )
        } else {
            content
        }
        #else
        content
        #endif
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

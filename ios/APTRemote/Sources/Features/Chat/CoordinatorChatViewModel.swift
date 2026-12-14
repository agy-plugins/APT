import Foundation
import Observation

public struct BusyConfirmationState: Identifiable, Sendable, Equatable {
    public var id: String { clientRequestId }
    public let clientRequestId: String
    public let message: String
    public let attachments: [DraftAttachment]
    public let runState: String
    public let liveState: CoordinatorLiveDTO?

    /// 严格契约：仅当 runState == "UNKNOWN"（实时探针超时）时才允许二次确认 send_anyway；
    /// 已知活跃态（如 RUN_STATE_RUNNING）绝对禁止 send_anyway，仅提供 cancel_and_send。
    public var allowsSendAnyway: Bool {
        let clean = runState.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty || clean == "UNKNOWN"
    }

    public init(
        clientRequestId: String,
        message: String,
        attachments: [DraftAttachment] = [],
        runState: String,
        liveState: CoordinatorLiveDTO?
    ) {
        self.clientRequestId = clientRequestId
        self.message = message
        self.attachments = attachments
        self.runState = runState
        self.liveState = liveState
    }
}

public struct UncertainSendState: Identifiable, Sendable, Equatable {
    public var id: String { clientRequestId }
    public let clientRequestId: String
    public let message: String
    public let attachments: [DraftAttachment]
    public let errorMessage: String

    public init(
        clientRequestId: String,
        message: String,
        attachments: [DraftAttachment] = [],
        errorMessage: String
    ) {
        self.clientRequestId = clientRequestId
        self.message = message
        self.attachments = attachments
        self.errorMessage = errorMessage
    }
}

@MainActor
@Observable
public final class CoordinatorChatViewModel {
    public let host: HostProfile
    public let scopeKey: String
    public let coordinatorId: String
    public let projectName: String

    public private(set) var items: [TranscriptItemDTO] = []
    public private(set) var optimisticMessages: [OptimisticOutgoingMessage] = []
    public private(set) var sideThreads: [RemoteSideThreadDTO] = []
    public private(set) var liveState: CoordinatorLiveDTO = CoordinatorLiveDTO()
    public private(set) var waitingForUserLocked: Bool = false
    public private(set) var lsOnline: Bool
    public private(set) var activeActivity: String = ""
    public private(set) var stepCount: Int = 0
    public private(set) var lastMessagesStamp: String?
    public private(set) var activityStartedAt: Date?
    public private(set) var isLoading: Bool = false
    public private(set) var isSending: Bool = false
    public private(set) var isCanceling: Bool = false
    public private(set) var isUnauthorized: Bool = false
    public private(set) var consecutivePollFailures: Int = 0
    public private(set) var forceScrollToBottomToken: Int = 0
    public private(set) var incomingContentNoticeToken: Int = 0
    public private(set) var busyConfirmation: BusyConfirmationState?
    public private(set) var uncertainSendState: UncertainSendState?
    public private(set) var statusMessage: String?
    public private(set) var errorMessage: String?
    public private(set) var transientBanner: ChatFeedbackBanner?
    public private(set) var cancelFeedbackToken: Int = 0
    public private(set) var cancelFeedbackKind: ChatFeedbackKind = .info

    public var composerText: String = ""
    public var selectedSlashCommand: LeadingSlashCommand = .none
    public var draftAttachments: [DraftAttachment] = []

    private let client: APTRemoteClientProtocol
    private let idempotencyManager: IdempotencyKeyManager
    private let diagnosticsStore: ClientDiagnosticsStore
    private let onUnauthorized: (@MainActor (String) -> Void)?
    private let pollingDriver = ChatAdaptivePollingDriver()
    private var optimisticBaselinesById: [String: OptimisticDeduplicationBaseline] = [:]
    private var consumedOptimisticServerIds: Set<String> = []
    private var loadGeneration: Int = 0
    private var isLoadInFlight: Bool = false
    private var visibleLoadingCount: Int = 0
    private var hasCompletedInitialLoad: Bool = false
    private var dismissedLoadErrorMessage: String?

    public init(
        host: HostProfile,
        scopeKey: String,
        coordinatorId: String,
        projectName: String,
        initialLsOnline: Bool = true,
        client: APTRemoteClientProtocol,
        idempotencyManager: IdempotencyKeyManager,
        diagnosticsStore: ClientDiagnosticsStore = .shared,
        onUnauthorized: (@MainActor (String) -> Void)? = nil
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectName = projectName
        self.lsOnline = initialLsOnline
        self.client = client
        self.idempotencyManager = idempotencyManager
        self.diagnosticsStore = diagnosticsStore
        self.onUnauthorized = onUnauthorized
    }

    public var isControlRole: Bool {
        host.role == .control
    }

    public var canComposeAndSend: Bool {
        isControlRole && lsOnline && !waitingForUserLocked
    }

    public var isLiveThinkingActive: Bool {
        !isUnauthorized && !waitingForUserLocked && (liveState.isRunning || !optimisticMessages.isEmpty)
    }

    public var tailScrollSignature: String {
        ChatOptimisticHelper.tailScrollSignature(
            items: items,
            totalOrStepCount: stepCount,
            optimisticMessages: optimisticMessages,
            isRunning: !waitingForUserLocked && liveState.isRunning
        )
    }

    public func pollingIntervalSeconds(now: Date = Date()) -> Double {
        pollingDriver.consecutiveFailures = consecutivePollFailures
        return pollingDriver.pollingIntervalSeconds(
            isRunning: liveState.isRunning,
            hasOptimisticMessages: !optimisticMessages.isEmpty,
            now: now
        )
    }

    public func runForegroundPollingLoop(
        isSceneActive: @escaping @MainActor () -> Bool,
        isHostUnauthorized: @escaping @MainActor () -> Bool,
        nowProvider: @escaping @MainActor () -> Date = { @MainActor in Date() },
        sleepAction: @escaping @Sendable (TimeInterval) async throws -> Void = { @Sendable seconds in
            try await Task.sleep(for: .seconds(seconds))
        }
    ) async {
        // 同宿主机重新配对（!isHostUnauthorized()）重启前景轮询时自愈复位 isUnauthorized
        if !isHostUnauthorized() && isUnauthorized {
            isUnauthorized = false
            consecutivePollFailures = 0
            pollingDriver.resetForReauth()
        }
        await pollingDriver.runLoop(
            shouldContinue: { [weak self] in
                guard let self else { return false }
                return isSceneActive() && !isHostUnauthorized() && !self.isUnauthorized
            },
            intervalProvider: { [weak self] now in
                self?.pollingIntervalSeconds(now: now) ?? ChatAdaptivePollingDriver.idleIntervalSeconds
            },
            nowProvider: nowProvider,
            onInitialLoad: { [weak self] in
                guard let self else { return }
                await self.loadMessages(refresh: false, silent: self.hasCompletedInitialLoad)
            },
            onPoll: { [weak self] in
                await self?.loadMessages(refresh: false, silent: true)
            },
            sleepAction: sleepAction
        )
    }

    public var composedDraftMessage: String {
        let trimmed = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if selectedSlashCommand == .none { return trimmed }
        if trimmed.hasPrefix("/") { return trimmed }
        return "\(selectedSlashCommand.rawValue) \(trimmed)"
    }

    public func reportAttachmentError(_ message: String) {
        presentFeedback(kind: .error, origin: .attachment, message: message, autoDismissSeconds: nil, haptic: false)
    }

    public func dismissTransientBanner(matching id: UUID? = nil) {
        if let id, transientBanner?.id != id {
            return
        }
        if let current = transientBanner, current.origin == .load {
            dismissedLoadErrorMessage = current.message
        }
        transientBanner = nil
    }

    private func refreshActivityStartedAt(now: Date = Date()) {
        if isLiveThinkingActive {
            if activityStartedAt == nil {
                activityStartedAt = now
            }
        } else if activityStartedAt != nil {
            activityStartedAt = nil
        }
    }

    private func handleUnauthorized(message: String) {
        isUnauthorized = true
        lastMessagesStamp = nil
        optimisticMessages.removeAll()
        optimisticBaselinesById.removeAll()
        consumedOptimisticServerIds.removeAll()
        liveState = CoordinatorLiveDTO()
        activeActivity = ""
        waitingForUserLocked = false
        pollingDriver.resetForReauth()
        refreshActivityStartedAt()
        onUnauthorized?(message)
    }

    private func presentFeedback(
        kind: ChatFeedbackKind,
        origin: ChatFeedbackOrigin = .general,
        message: String,
        autoDismissSeconds: TimeInterval? = nil,
        isProgress: Bool = false,
        haptic: Bool = false
    ) {
        switch kind {
        case .info, .success:
            statusMessage = message
            errorMessage = nil
        case .warning, .error:
            errorMessage = message
            statusMessage = nil
        }
        transientBanner = ChatFeedbackBanner(
            kind: kind,
            origin: origin,
            message: message,
            autoDismissSeconds: autoDismissSeconds,
            isProgress: isProgress
        )
        if haptic {
            cancelFeedbackKind = kind
            cancelFeedbackToken += 1
        }
    }

    public func loadMessages(
        refresh: Bool = false,
        silent: Bool = false,
        preserveSuccessBanner: Bool = false
    ) async {
        // 单飞防重叠：静默后台轮询若遇已有在途加载直接跳过，显式刷新则递增代际序号防旧回包覆盖
        if silent && !refresh && isLoadInFlight {
            return
        }
        loadGeneration += 1
        let currentGen = loadGeneration
        isLoadInFlight = true
        if !silent {
            visibleLoadingCount += 1
            isLoading = true
            dismissedLoadErrorMessage = nil
        }
        defer {
            if !silent {
                visibleLoadingCount = max(0, visibleLoadingCount - 1)
                isLoading = (visibleLoadingCount > 0)
            }
            if currentGen == loadGeneration {
                isLoadInFlight = false
            }
        }

        do {
            let stampToSend: String? = refresh ? nil : lastMessagesStamp
            let res = try await client.fetchCoordinatorMessages(
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                limit: 80,
                refresh: refresh,
                sinceStamp: stampToSend
            )
            guard currentGen == loadGeneration else { return }

            consecutivePollFailures = 0
            pollingDriver.consecutiveFailures = 0
            dismissedLoadErrorMessage = nil
            if self.isUnauthorized { self.isUnauthorized = false }
            if res.unchanged != true || res.hasLsOnlineField {
                if self.lsOnline != res.lsOnline { self.lsOnline = res.lsOnline }
            }

            if res.unchanged == true {
                if let stamp = res.stamp, !stamp.isEmpty {
                    self.lastMessagesStamp = stamp
                }
                if res.hasLiveStateField && self.liveState != res.liveState {
                    self.liveState = res.liveState
                }
                if res.hasWaitingForUserLockedField {
                    let locked = res.waitingForUserLocked
                        || (res.hasLiveStateField ? res.liveState.waitingForUserLocked : self.liveState.waitingForUserLocked)
                    if self.waitingForUserLocked != locked {
                        self.waitingForUserLocked = locked
                    }
                }
                if res.hasActiveActivityField {
                    if self.activeActivity != res.activeActivity {
                        self.activeActivity = res.activeActivity
                    }
                } else if res.hasLiveStateField && !res.liveState.isRunning && !self.activeActivity.isEmpty {
                    self.activeActivity = ""
                }
                if res.hasSideThreadsField && self.sideThreads != res.sideThreads {
                    self.sideThreads = res.sideThreads
                }
                if !self.optimisticMessages.isEmpty && !isSending && !self.liveState.isRunning {
                    let now = Date()
                    self.optimisticMessages.removeAll { opt in
                        let expired = opt.status == .deliveredAwaitingFlush && now.timeIntervalSince(opt.createdAt) > 90
                        if expired {
                            self.optimisticBaselinesById.removeValue(forKey: opt.id)
                        }
                        return expired
                    }
                }
                refreshActivityStartedAt()
            } else {
                self.lastMessagesStamp = res.stamp
                if self.liveState != res.liveState { self.liveState = res.liveState }
                let locked = res.waitingForUserLocked || res.liveState.waitingForUserLocked
                if self.waitingForUserLocked != locked { self.waitingForUserLocked = locked }
                if self.activeActivity != res.activeActivity { self.activeActivity = res.activeActivity }
                if self.stepCount != res.stepCount { self.stepCount = res.stepCount }

                let previousItems = self.items
                if self.items != res.items { self.items = res.items }
                if self.sideThreads != res.sideThreads { self.sideThreads = res.sideThreads }

                let removedOptimistic = ChatOptimisticHelper.pruneDelivered(
                    optimisticMessages: &self.optimisticMessages,
                    baselines: &self.optimisticBaselinesById,
                    consumedServerIds: &self.consumedOptimisticServerIds,
                    against: res.items,
                    isSending: isSending,
                    isRunning: self.liveState.isRunning
                )
                if !self.consumedOptimisticServerIds.isEmpty {
                    let activeIds = Set(res.items.map(\.id))
                    self.consumedOptimisticServerIds.formIntersection(activeIds)
                }
                if hasCompletedInitialLoad {
                    if ChatOptimisticHelper.hasNewExternalContent(
                        previousItems: previousItems,
                        newItems: res.items,
                        removedOptimisticMessages: removedOptimistic
                    ) {
                        incomingContentNoticeToken += 1
                    }
                }
                hasCompletedInitialLoad = true
                refreshActivityStartedAt()
            }

            if let uncertain = uncertainSendState, !uncertain.message.isEmpty {
                let normPending = IdempotencyKeyManager.normalizeMessage(uncertain.message)
                let landed = self.items.contains {
                    $0.kind == "user" && IdempotencyKeyManager.normalizeMessage($0.text ?? "") == normPending
                }
                if landed {
                    await idempotencyManager.markDelivered(hostId: host.id, coordinatorId: coordinatorId)
                    uncertainSendState = nil
                    presentFeedback(
                        kind: .success,
                        origin: .send,
                        message: "已核对总控转录：上一条消息已确认送达。",
                        autoDismissSeconds: 3,
                        haptic: false
                    )
                }
            } else if !preserveSuccessBanner,
                      transientBanner?.origin == .load || (transientBanner == nil && errorMessage != nil) {
                errorMessage = nil
                if transientBanner?.origin == .load {
                    transientBanner = nil
                }
            }
        } catch is CancellationError {
            if currentGen == loadGeneration,
               transientBanner?.origin == .cancel,
               transientBanner?.isProgress == true {
                transientBanner = nil
            }
            return
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            if currentGen == loadGeneration,
               transientBanner?.origin == .cancel,
               transientBanner?.isProgress == true {
                transientBanner = nil
            }
            return
        } catch let err as APTRemoteError {
            guard currentGen == loadGeneration, !Task.isCancelled else { return }
            if case .unauthorized(_, let msg) = err {
                handleUnauthorized(message: msg)
                diagnosticsStore.record(
                    level: .warn,
                    category: .chat,
                    event: "coordinator_load_unauthorized",
                    routeTemplate: "/_r/api/v1/coordinator/messages",
                    method: "GET",
                    httpStatus: 401,
                    errorCode: err.diagnosticCode,
                    hostOrigin: host.origin
                )
                presentLoadFailure(message: err.localizedDescription, silent: silent, preserveSuccessBanner: preserveSuccessBanner)
                return
            }
            if case .lsOffline = err {
                self.lsOnline = false
            }
            let message: String
            if case .lsOffline(let msg, _) = err {
                message = msg
            } else {
                message = err.localizedDescription
            }
            diagnosticsStore.record(
                level: err.diagnosticCode == "ls_offline" ? .warn : .error,
                category: .chat,
                event: "coordinator_load_failed",
                routeTemplate: "/_r/api/v1/coordinator/messages",
                method: "GET",
                errorCode: err.diagnosticCode,
                hostOrigin: host.origin,
                meta: ["silent": .bool(silent), "consecutiveFailures": .int(consecutivePollFailures + 1)]
            )
            presentLoadFailure(message: message, silent: silent, preserveSuccessBanner: preserveSuccessBanner)
        } catch {
            guard currentGen == loadGeneration, !Task.isCancelled else { return }
            diagnosticsStore.record(
                level: .error,
                category: .chat,
                event: "coordinator_load_failed",
                routeTemplate: "/_r/api/v1/coordinator/messages",
                method: "GET",
                errorCode: "unexpected_error",
                hostOrigin: host.origin,
                meta: ["silent": .bool(silent), "consecutiveFailures": .int(consecutivePollFailures + 1)]
            )
            presentLoadFailure(message: error.localizedDescription, silent: silent, preserveSuccessBanner: preserveSuccessBanner)
        }
    }

    private func presentLoadFailure(message: String, silent: Bool, preserveSuccessBanner: Bool) {
        consecutivePollFailures += 1
        pollingDriver.consecutiveFailures = consecutivePollFailures
        if shouldPreserveExistingBannerOnLoadFailure(preserveSuccessBanner: preserveSuccessBanner) {
            return
        }
        if silent {
            if transientBanner?.message == message || dismissedLoadErrorMessage == message {
                errorMessage = message
                return
            }
        }
        presentFeedback(kind: .error, origin: .load, message: message, autoDismissSeconds: nil, haptic: false)
    }

    private func shouldPreserveExistingBannerOnLoadFailure(preserveSuccessBanner: Bool) -> Bool {
        if preserveSuccessBanner,
           transientBanner?.origin == .cancel,
           transientBanner?.kind == .success {
            return true
        }
        if let existing = transientBanner,
           existing.origin != .load,
           existing.kind == .error {
            return true
        }
        return false
    }

    private struct DraftRestoreSnapshot {
        let text: String
        let slash: LeadingSlashCommand
        let attachments: [DraftAttachment]
    }

    @discardableResult
    public func sendDraft() async -> Bool {
        let message = composedDraftMessage
        let attachmentsSnapshot = draftAttachments
        guard !message.isEmpty || !attachmentsSnapshot.isEmpty else { return false }

        let restoreSnapshot = DraftRestoreSnapshot(
            text: composerText,
            slash: selectedSlashCommand,
            attachments: attachmentsSnapshot
        )
        let digests = attachmentsSnapshot.map(\.sha256Digest)
        let reqId = await idempotencyManager.resolveClientRequestId(
            hostId: host.id,
            coordinatorId: coordinatorId,
            message: message,
            attachmentDigests: digests
        )
        return await executeSend(
            message: message,
            attachments: attachmentsSnapshot,
            clientRequestId: reqId,
            forceMode: .none,
            clearDraftOnSuccess: true,
            draftSnapshotToClearAndRestore: restoreSnapshot
        )
    }

    @discardableResult
    public func confirmBusyCancelAndSend() async -> Bool {
        guard let busy = busyConfirmation else { return false }
        let matchesComposer = (composedDraftMessage == busy.message && draftAttachments == busy.attachments)
        let restoreSnapshot: DraftRestoreSnapshot? = matchesComposer
            ? DraftRestoreSnapshot(text: composerText, slash: selectedSlashCommand, attachments: draftAttachments)
            : nil
        return await executeSend(
            message: busy.message,
            attachments: busy.attachments,
            clientRequestId: busy.clientRequestId,
            forceMode: .cancelAndSend,
            clearDraftOnSuccess: matchesComposer,
            draftSnapshotToClearAndRestore: restoreSnapshot
        )
    }

    @discardableResult
    public func confirmBusySendAnyway() async -> Bool {
        guard let busy = busyConfirmation, busy.allowsSendAnyway else {
            presentFeedback(
                kind: .error,
                message: "当前总控处于明确运行态，仅支持先停再发。",
                autoDismissSeconds: nil,
                haptic: true
            )
            return false
        }
        let matchesComposer = (composedDraftMessage == busy.message && draftAttachments == busy.attachments)
        let restoreSnapshot: DraftRestoreSnapshot? = matchesComposer
            ? DraftRestoreSnapshot(text: composerText, slash: selectedSlashCommand, attachments: draftAttachments)
            : nil
        return await executeSend(
            message: busy.message,
            attachments: busy.attachments,
            clientRequestId: busy.clientRequestId,
            forceMode: .sendAnyway,
            clearDraftOnSuccess: matchesComposer,
            draftSnapshotToClearAndRestore: restoreSnapshot
        )
    }

    public func dismissBusyConfirmation() {
        let shouldClearBusyModalError = busyConfirmation != nil
            && transientBanner?.origin == .send
            && transientBanner?.kind == .error
        busyConfirmation = nil
        if shouldClearBusyModalError {
            transientBanner = nil
            errorMessage = nil
        }
    }

    @discardableResult
    public func retryUncertainSendSafely() async -> Bool {
        guard let pending = uncertainSendState else { return false }
        let matchesComposer = (composedDraftMessage == pending.message && draftAttachments == pending.attachments)
        let restoreSnapshot: DraftRestoreSnapshot? = matchesComposer
            ? DraftRestoreSnapshot(text: composerText, slash: selectedSlashCommand, attachments: draftAttachments)
            : nil
        return await executeSend(
            message: pending.message,
            attachments: pending.attachments,
            clientRequestId: pending.clientRequestId,
            forceMode: .none,
            clearDraftOnSuccess: matchesComposer,
            draftSnapshotToClearAndRestore: restoreSnapshot
        )
    }

    public func emergencyCancel(forceTree: Bool = false) async {
        guard isControlRole, !isCanceling else { return }
        isCanceling = true
        presentFeedback(
            kind: .info,
            origin: .cancel,
            message: "正在停止总控…",
            autoDismissSeconds: nil,
            isProgress: true,
            haptic: true
        )
        defer { isCanceling = false }
        do {
            let res = try await client.cancelCoordinator(
                host: host,
                request: CoordinatorCancelRequest(
                    coordinatorId: coordinatorId,
                    killBackgroundTasks: true,
                    forceTree: forceTree
                )
            )
            diagnosticsStore.record(
                level: .info,
                category: .chat,
                event: "coordinator_cancel_ok",
                routeTemplate: "/_r/api/v1/coordinator/cancel",
                method: "POST",
                hostOrigin: host.origin,
                meta: ["alreadyIdle": .bool(res.alreadyIdle), "forceTree": .bool(forceTree)]
            )
            waitingForUserLocked = false
            let successText = res.alreadyIdle ? "总控已停止" : "已发送停止指令"
            presentFeedback(
                kind: .success,
                origin: .cancel,
                message: successText,
                autoDismissSeconds: 3,
                isProgress: false,
                haptic: true
            )
            await loadMessages(refresh: true, preserveSuccessBanner: true)
        } catch is CancellationError {
            if transientBanner?.origin == .cancel && transientBanner?.isProgress == true {
                transientBanner = nil
            }
            return
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            if transientBanner?.origin == .cancel && transientBanner?.isProgress == true {
                transientBanner = nil
            }
            return
        } catch let err as APTRemoteError {
            guard !Task.isCancelled else { return }
            diagnosticsStore.record(
                level: .error,
                category: .chat,
                event: "coordinator_cancel_failed",
                routeTemplate: "/_r/api/v1/coordinator/cancel",
                method: "POST",
                errorCode: err.diagnosticCode,
                hostOrigin: host.origin
            )
            let reason: String
            if case .lsOffline(let msg, _) = err {
                lsOnline = false
                reason = msg.isEmpty ? err.localizedDescription : msg
            } else {
                if case .unauthorized(_, let msg) = err {
                    handleUnauthorized(message: msg)
                }
                reason = err.localizedDescription
            }
            presentFeedback(
                kind: .error,
                origin: .cancel,
                message: "停止失败：\(reason)",
                autoDismissSeconds: nil,
                isProgress: false,
                haptic: true
            )
        } catch {
            guard !Task.isCancelled else { return }
            presentFeedback(
                kind: .error,
                origin: .cancel,
                message: "停止失败：\(error.localizedDescription)",
                autoDismissSeconds: nil,
                isProgress: false,
                haptic: true
            )
        }
    }

    private func executeSend(
        message: String,
        attachments: [DraftAttachment],
        clientRequestId: String,
        forceMode: CoordinatorForceMode,
        clearDraftOnSuccess: Bool,
        draftSnapshotToClearAndRestore: DraftRestoreSnapshot? = nil
    ) async -> Bool {
        guard !isSending else { return false }
        guard isControlRole else {
            presentFeedback(kind: .error, message: "当前设备为只读观战模式，无法发送消息。", autoDismissSeconds: nil)
            return false
        }
        guard !waitingForUserLocked else {
            presentFeedback(kind: .error, message: "总控正在等待桌面端人工审批或确认（无远程应答接口）。", autoDismissSeconds: nil)
            return false
        }

        guard message.utf8.count <= 65_536 else {
            presentFeedback(kind: .error, message: "消息体积超过 64 KB（65536 字节）限制，请精简后发送。", autoDismissSeconds: nil)
            return false
        }

        let uploadAttachments: [RemoteAttachmentUploadDTO]?
        do {
            if attachments.isEmpty {
                uploadAttachments = nil
            } else {
                uploadAttachments = try AttachmentPayloadBuilder.buildUploadDTOs(from: attachments)
            }
        } catch {
            presentFeedback(kind: .error, message: error.localizedDescription, autoDismissSeconds: nil)
            return false
        }

        isSending = true
        errorMessage = nil
        statusMessage = nil
        if transientBanner?.kind == .error {
            transientBanner = nil
        }
        defer { isSending = false }

        // 0ms 本地乐观用户气泡：在网络 await 前立即压入列表并清空输入框、触发滚底
        let now = Date()
        let wasBusyAtSend = liveState.isRunning || !optimisticMessages.isEmpty
        optimisticBaselinesById[clientRequestId] = ChatOptimisticHelper.buildBaseline(
            from: items,
            wasRunningAtSend: wasBusyAtSend
        )
        optimisticMessages.removeAll { $0.id == clientRequestId }
        for att in attachments where att.category == .image {
            LocalThumbnailCache.shared.warm(forKey: att.sha256Digest, thumbnailData: att.previewImageData)
        }
        let attachmentPreviews = attachments.map {
            OptimisticAttachmentPreview(
                id: $0.id.uuidString,
                name: $0.name,
                category: $0.category,
                cacheKey: $0.sha256Digest,
                previewImageData: $0.previewImageData
            )
        }
        optimisticMessages.append(
            OptimisticOutgoingMessage(
                id: clientRequestId,
                text: message,
                attachments: attachmentPreviews,
                createdAt: now,
                status: .sending
            )
        )
        let didClearDraftOnInsert = clearDraftOnSuccess && draftSnapshotToClearAndRestore != nil
        if didClearDraftOnInsert {
            composerText = ""
            selectedSlashCommand = .none
            draftAttachments = []
        }
        forceScrollToBottomToken += 1
        refreshActivityStartedAt(now: now)
        pollingDriver.noteSendActivity(now: now)

        let req = CoordinatorSendRequest(
            coordinatorId: coordinatorId,
            workspaceKey: scopeKey,
            clientRequestId: clientRequestId,
            message: message,
            forceMode: forceMode,
            attachments: uploadAttachments
        )

        do {
            let res = try await client.sendCoordinatorMessage(host: host, request: req)
            diagnosticsStore.record(
                level: .info,
                category: .chat,
                event: "coordinator_send_ok",
                routeTemplate: "/_r/api/v1/coordinator/send",
                method: "POST",
                hostOrigin: host.origin,
                meta: [
                    "forceMode": .string(forceMode.rawValue),
                    "attachmentCount": .int(attachments.count),
                    "idempotentReplay": .bool(res.idempotentReplay ?? false),
                ]
            )
            await idempotencyManager.markDelivered(hostId: host.id, coordinatorId: coordinatorId)
            busyConfirmation = nil
            uncertainSendState = nil
            if let idx = optimisticMessages.firstIndex(where: { $0.id == clientRequestId }) {
                optimisticMessages[idx].status = .deliveredAwaitingFlush
            }
            if clearDraftOnSuccess && !didClearDraftOnInsert {
                composerText = ""
                selectedSlashCommand = .none
                draftAttachments = []
            }
            pollingDriver.noteSendActivity()
            refreshActivityStartedAt()
            if res.idempotentReplay == true || res.verifiedViaTranscript == true {
                presentFeedback(
                    kind: .success,
                    origin: .send,
                    message: "总控已确认接收该请求（幂等安全校验通过）。",
                    autoDismissSeconds: 3,
                    haptic: forceMode == .cancelAndSend
                )
            } else if forceMode == .cancelAndSend {
                presentFeedback(
                    kind: .success,
                    origin: .send,
                    message: "已停止上一回合并发送消息。",
                    autoDismissSeconds: 3,
                    haptic: true
                )
            }
            await loadMessages(refresh: true, silent: true, preserveSuccessBanner: true)
            return true
        } catch is CancellationError {
            rollbackFailedOptimisticMessage(id: clientRequestId, restoreDraft: didClearDraftOnInsert ? draftSnapshotToClearAndRestore : nil)
            if transientBanner?.origin == .cancel && transientBanner?.isProgress == true {
                transientBanner = nil
            }
            return false
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            rollbackFailedOptimisticMessage(id: clientRequestId, restoreDraft: didClearDraftOnInsert ? draftSnapshotToClearAndRestore : nil)
            if transientBanner?.origin == .cancel && transientBanner?.isProgress == true {
                transientBanner = nil
            }
            return false
        } catch let err as APTRemoteError {
            rollbackFailedOptimisticMessage(id: clientRequestId, restoreDraft: didClearDraftOnInsert ? draftSnapshotToClearAndRestore : nil)
            guard !Task.isCancelled else { return false }
            diagnosticsStore.record(
                level: .warn,
                category: .chat,
                event: "coordinator_send_failed",
                routeTemplate: "/_r/api/v1/coordinator/send",
                method: "POST",
                errorCode: err.diagnosticCode,
                hostOrigin: host.origin,
                meta: [
                    "forceMode": .string(forceMode.rawValue),
                    "attachmentCount": .int(attachments.count),
                ]
            )
            switch err {
            case .unauthorized(_, let msg):
                self.busyConfirmation = nil
                handleUnauthorized(message: msg)
                presentFeedback(kind: .error, origin: .send, message: err.localizedDescription, autoDismissSeconds: nil, haptic: forceMode != .none)

            case .lsOffline(let msg, _):
                self.lsOnline = false
                self.busyConfirmation = nil
                presentFeedback(kind: .error, origin: .send, message: msg, autoDismissSeconds: nil, haptic: forceMode != .none)

            case .coordinatorWaitingForUser(let env):
                self.waitingForUserLocked = true
                if let live = env.liveState {
                    self.liveState = live
                }
                self.busyConfirmation = nil
                presentFeedback(
                    kind: .error,
                    origin: .send,
                    message: env.error ?? "总控正在等待桌面端人工审批或确认（无远程应答接口）。",
                    autoDismissSeconds: nil,
                    haptic: forceMode != .none
                )

            case .coordinatorBusy(let env):
                let rs = env.runState ?? env.liveState?.runState ?? "UNKNOWN"
                self.busyConfirmation = BusyConfirmationState(
                    clientRequestId: clientRequestId,
                    message: message,
                    attachments: attachments,
                    runState: rs,
                    liveState: env.liveState
                )
                if forceMode != .none {
                    let msg = (env.error?.isEmpty == false)
                        ? (env.error ?? "")
                        : "总控仍在忙碌中，尚未完成停止，请稍后再试或点击顶部停止按钮。"
                    presentFeedback(kind: .error, origin: .send, message: msg, autoDismissSeconds: nil, haptic: true)
                }

            case .duplicateInFlight(_, let msg):
                presentFeedback(
                    kind: .info,
                    origin: .send,
                    message: msg.isEmpty ? "同请求正在投递中，正在刷新核对…" : msg,
                    autoDismissSeconds: 3
                )
                await loadMessages(refresh: true, silent: true, preserveSuccessBanner: true)

            case .idempotencyConflict(_, let msg):
                await idempotencyManager.invalidateOnConflict(hostId: host.id, coordinatorId: coordinatorId)
                self.busyConfirmation = nil
                self.uncertainSendState = nil
                presentFeedback(
                    kind: .error,
                    origin: .send,
                    message: msg.isEmpty ? "检测到消息正文或附件已变更，请重新点击发送以使用新请求 ID。" : msg,
                    autoDismissSeconds: nil,
                    haptic: true
                )

            case .coordinatorSendUncertain(_, _, let msg):
                self.busyConfirmation = nil
                self.uncertainSendState = UncertainSendState(
                    clientRequestId: clientRequestId,
                    message: message,
                    attachments: attachments,
                    errorMessage: msg
                )
                presentFeedback(
                    kind: .warning,
                    origin: .send,
                    message: "送达状态未确认：\(msg)",
                    autoDismissSeconds: nil,
                    haptic: forceMode != .none
                )

            case .timeout(let seconds):
                self.busyConfirmation = nil
                let timeoutMsg = "发送请求超时（\(seconds) 秒），送达状态未确认"
                self.uncertainSendState = UncertainSendState(
                    clientRequestId: clientRequestId,
                    message: message,
                    attachments: attachments,
                    errorMessage: timeoutMsg
                )
                presentFeedback(kind: .error, origin: .send, message: timeoutMsg, autoDismissSeconds: nil, haptic: true)

            case .transport(let detail):
                self.busyConfirmation = nil
                let transportMsg = "网络连接中断（\(detail)），送达状态未确认"
                self.uncertainSendState = UncertainSendState(
                    clientRequestId: clientRequestId,
                    message: message,
                    attachments: attachments,
                    errorMessage: transportMsg
                )
                presentFeedback(kind: .error, origin: .send, message: transportMsg, autoDismissSeconds: nil, haptic: true)

            case .serverError(let status, _, _, _) where !attachments.isEmpty && (status == 400 || status == 404 || status == 413):
                presentFeedback(
                    kind: .error,
                    origin: .send,
                    message: "当前宿主机 APT 桌面插件可能为旧版本（rev \(host.apiRevision)），暂不支持携带图片/文件附件发送；升级桌面插件即可解锁。",
                    autoDismissSeconds: nil,
                    haptic: true
                )

            case .serverError(let status, let code, let message, _):
                let detail: String
                if code == "CANCEL_CONFIRMATION_FAILED" {
                    let base = message.isEmpty ? "总控未能确认停止（HTTP \(status)）" : message
                    detail = "先停再发失败：\(base)"
                } else {
                    detail = message.isEmpty ? "服务端错误（HTTP \(status) / \(code)）" : message
                }
                presentFeedback(kind: .error, origin: .send, message: detail, autoDismissSeconds: nil, haptic: true)

            default:
                presentFeedback(
                    kind: .error,
                    origin: .send,
                    message: err.localizedDescription,
                    autoDismissSeconds: nil,
                    haptic: forceMode != .none
                )
            }
            return false
        } catch {
            rollbackFailedOptimisticMessage(id: clientRequestId, restoreDraft: didClearDraftOnInsert ? draftSnapshotToClearAndRestore : nil)
            guard !Task.isCancelled else { return false }
            presentFeedback(
                kind: .error,
                origin: .send,
                message: error.localizedDescription,
                autoDismissSeconds: nil,
                haptic: forceMode != .none
            )
            return false
        }
    }

    private func rollbackFailedOptimisticMessage(id: String, restoreDraft: DraftRestoreSnapshot?) {
        optimisticMessages.removeAll { $0.id == id }
        optimisticBaselinesById.removeValue(forKey: id)
        if let restoreDraft,
           composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           draftAttachments.isEmpty {
            composerText = restoreDraft.text
            selectedSlashCommand = restoreDraft.slash
            draftAttachments = restoreDraft.attachments
        }
        refreshActivityStartedAt()
    }
}

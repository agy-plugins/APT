import Foundation
import Observation

@MainActor
@Observable
public final class ThreadChatViewModel {
    public let host: HostProfile
    public let scopeKey: String
    public let coordinatorId: String
    public let threadId: String

    public private(set) var localId: String
    public private(set) var conversationId: String = ""
    public private(set) var title: String
    public private(set) var engine: String = "antigravity"
    public private(set) var status: String = "idle"
    public private(set) var lsOnline: Bool
    public private(set) var liveState: CoordinatorLiveDTO = CoordinatorLiveDTO()
    public private(set) var messages: [TranscriptItemDTO] = []
    public private(set) var optimisticMessages: [OptimisticOutgoingMessage] = []
    public private(set) var lastMessagesStamp: String?
    public private(set) var activityStartedAt: Date?
    public private(set) var isLoading: Bool = false
    public private(set) var isSending: Bool = false
    public private(set) var isUnauthorized: Bool = false
    public private(set) var isUnsupportedLegacyHost: Bool = false
    public private(set) var forceScrollToBottomToken: Int = 0
    public private(set) var incomingContentNoticeToken: Int = 0
    public private(set) var statusMessage: String?
    public private(set) var errorMessage: String?
    public private(set) var transientBanner: ChatFeedbackBanner?
    public private(set) var cancelFeedbackToken: Int = 0
    public private(set) var cancelFeedbackKind: ChatFeedbackKind = .info
    public private(set) var consecutivePollFailures: Int = 0

    /// 预留至后端提供 /_r/api/v1/thread/cancel 端点后接入停止加载态
    public var isCanceling: Bool { false }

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
        threadId: String,
        titleHint: String,
        initialLsOnline: Bool = true,
        client: APTRemoteClientProtocol,
        idempotencyManager: IdempotencyKeyManager,
        diagnosticsStore: ClientDiagnosticsStore = .shared,
        onUnauthorized: (@MainActor (String) -> Void)? = nil
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.threadId = threadId
        self.localId = threadId
        self.title = titleHint.isEmpty ? threadId : titleHint
        self.lsOnline = initialLsOnline
        self.client = client
        self.idempotencyManager = idempotencyManager
        self.diagnosticsStore = diagnosticsStore
        self.onUnauthorized = onUnauthorized
    }

    public var isControlRole: Bool {
        host.role == .control
    }

    public var waitingForUserLocked: Bool {
        liveState.waitingForUserLocked || liveState.runState == "RUN_STATE_WAITING_FOR_USER"
    }

    public var requiresLsForSend: Bool {
        engine.lowercased() == "antigravity"
    }

    public var inputDisabled: Bool {
        waitingForUserLocked || (requiresLsForSend && !lsOnline) || isUnsupportedLegacyHost
    }

    public var isLiveRunning: Bool {
        !waitingForUserLocked && (liveState.isRunning || status.lowercased() == "running")
    }

    public var isLiveThinkingActive: Bool {
        !isUnauthorized && !waitingForUserLocked && (isLiveRunning || !optimisticMessages.isEmpty)
    }

    public var tailScrollSignature: String {
        ChatOptimisticHelper.tailScrollSignature(
            items: messages,
            totalOrStepCount: messages.count,
            optimisticMessages: optimisticMessages,
            isRunning: isLiveRunning
        )
    }

    public var pollingBackoffIntervalSeconds: Double {
        pollingIntervalSeconds()
    }

    public func pollingIntervalSeconds(now: Date = Date()) -> Double {
        pollingDriver.consecutiveFailures = consecutivePollFailures
        return pollingDriver.pollingIntervalSeconds(
            isRunning: isLiveRunning,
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
                return isSceneActive()
                    && !self.isUnsupportedLegacyHost
                    && !isHostUnauthorized()
                    && !self.isUnauthorized
            },
            intervalProvider: { [weak self] now in
                self?.pollingIntervalSeconds(now: now) ?? ChatAdaptivePollingDriver.idleIntervalSeconds
            },
            nowProvider: nowProvider,
            onInitialLoad: { [weak self] in
                guard let self else { return }
                await self.loadMessages(silent: self.hasCompletedInitialLoad, forceFull: false)
            },
            onPoll: { [weak self] in
                await self?.loadMessages(silent: true, forceFull: false)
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
        presentFeedback(kind: .error, origin: .attachment, message: message, autoDismissSeconds: nil)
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
        if status.lowercased() == "running" {
            status = "idle"
        }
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

    public func loadMessages(silent: Bool = false, forceFull: Bool = false) async {
        if silent && !forceFull && isLoadInFlight {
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
            let stampToSend: String? = forceFull ? nil : lastMessagesStamp
            let res = try await client.fetchThreadMessages(
                host: host,
                scopeKey: scopeKey,
                threadId: threadId,
                limit: 80,
                sinceStamp: stampToSend
            )
            guard currentGen == loadGeneration else { return }

            consecutivePollFailures = 0
            pollingDriver.consecutiveFailures = 0
            dismissedLoadErrorMessage = nil
            if self.isUnauthorized { self.isUnauthorized = false }
            if self.isUnsupportedLegacyHost { self.isUnsupportedLegacyHost = false }
            if res.unchanged != true || res.hasLsOnlineField {
                if self.lsOnline != res.lsOnline { self.lsOnline = res.lsOnline }
            }

            if res.unchanged == true {
                if let stamp = res.stamp, !stamp.isEmpty {
                    self.lastMessagesStamp = stamp
                }
                if res.hasStatusField && !res.status.isEmpty {
                    if self.status != res.status {
                        self.status = res.status
                    }
                } else if res.hasLiveStateField {
                    let nextStatus: String
                    if res.liveState.waitingForUserLocked || res.liveState.runState == "RUN_STATE_WAITING_FOR_USER" {
                        nextStatus = "waiting"
                    } else if res.liveState.isRunning {
                        nextStatus = "running"
                    } else if self.status.lowercased() == "running" || self.status.lowercased() == "waiting" {
                        nextStatus = "idle"
                    } else {
                        nextStatus = self.status
                    }
                    if self.status != nextStatus {
                        self.status = nextStatus
                    }
                }
                if res.hasLiveStateField && self.liveState != res.liveState {
                    self.liveState = res.liveState
                }
                if !self.optimisticMessages.isEmpty && !isSending && !isLiveRunning {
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
                if !res.localId.isEmpty && self.localId != res.localId { self.localId = res.localId }
                if !res.conversationId.isEmpty && self.conversationId != res.conversationId { self.conversationId = res.conversationId }
                if !res.title.isEmpty && self.title != res.title { self.title = res.title }
                if !res.engine.isEmpty && self.engine != res.engine { self.engine = res.engine }
                if self.status != res.status { self.status = res.status }
                if self.liveState != res.liveState { self.liveState = res.liveState }

                let previousMessages = self.messages
                if self.messages != res.messages { self.messages = res.messages }

                let removedOptimistic = ChatOptimisticHelper.pruneDelivered(
                    optimisticMessages: &self.optimisticMessages,
                    baselines: &self.optimisticBaselinesById,
                    consumedServerIds: &self.consumedOptimisticServerIds,
                    against: res.messages,
                    isSending: isSending,
                    isRunning: isLiveRunning
                )
                if !self.consumedOptimisticServerIds.isEmpty {
                    let activeIds = Set(res.messages.map(\.id))
                    self.consumedOptimisticServerIds.formIntersection(activeIds)
                }
                if hasCompletedInitialLoad {
                    if ChatOptimisticHelper.hasNewExternalContent(
                        previousItems: previousMessages,
                        newItems: res.messages,
                        removedOptimisticMessages: removedOptimistic
                    ) {
                        incomingContentNoticeToken += 1
                    }
                }
                hasCompletedInitialLoad = true
                refreshActivityStartedAt()
            }

            // 仅清理加载链路自身产生的提示，绝不抹除 sendDraft / attachment 错误 Toast
            if transientBanner == nil || transientBanner?.origin == .load {
                if self.errorMessage != nil { self.errorMessage = nil }
                if transientBanner?.origin == .load {
                    transientBanner = nil
                }
            }
        } catch is CancellationError {
            return
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            return
        } catch let err as APTRemoteError {
            guard currentGen == loadGeneration, !Task.isCancelled else { return }
            if case .unauthorized(_, let msg) = err {
                handleUnauthorized(message: msg)
                diagnosticsStore.record(
                    level: .warn,
                    category: .chat,
                    event: "thread_load_unauthorized",
                    routeTemplate: "/_r/api/v1/thread/messages",
                    method: "GET",
                    httpStatus: 401,
                    errorCode: err.diagnosticCode,
                    hostOrigin: host.origin
                )
                presentLoadFailure(kind: .error, message: err.localizedDescription, silent: silent)
                return
            }
            if err.isUnsupportedEndpoint404 {
                self.isUnsupportedLegacyHost = true
                diagnosticsStore.record(
                    level: .warn,
                    category: .chat,
                    event: "thread_legacy_host_404",
                    routeTemplate: "/_r/api/v1/thread/messages",
                    method: "GET",
                    httpStatus: 404,
                    errorCode: err.diagnosticCode,
                    hostOrigin: host.origin
                )
                let msg = err.friendlyV2FeatureMessage(featureName: "子线程实时对话", apiRevision: host.apiRevision)
                presentLoadFailure(kind: .warning, message: msg, silent: silent)
            } else if case .lsOffline(let msg, _) = err {
                self.lsOnline = false
                diagnosticsStore.record(
                    level: .warn,
                    category: .chat,
                    event: "thread_load_failed",
                    routeTemplate: "/_r/api/v1/thread/messages",
                    method: "GET",
                    errorCode: err.diagnosticCode,
                    hostOrigin: host.origin,
                    meta: ["silent": .bool(silent), "consecutiveFailures": .int(consecutivePollFailures + 1)]
                )
                presentLoadFailure(kind: .error, message: msg, silent: silent)
            } else {
                diagnosticsStore.record(
                    level: .error,
                    category: .chat,
                    event: "thread_load_failed",
                    routeTemplate: "/_r/api/v1/thread/messages",
                    method: "GET",
                    errorCode: err.diagnosticCode,
                    hostOrigin: host.origin,
                    meta: ["silent": .bool(silent), "consecutiveFailures": .int(consecutivePollFailures + 1)]
                )
                presentLoadFailure(kind: .error, message: err.localizedDescription, silent: silent)
            }
        } catch {
            guard currentGen == loadGeneration, !Task.isCancelled else { return }
            diagnosticsStore.record(
                level: .error,
                category: .chat,
                event: "thread_load_failed",
                routeTemplate: "/_r/api/v1/thread/messages",
                method: "GET",
                errorCode: "unexpected_error",
                hostOrigin: host.origin,
                meta: ["silent": .bool(silent), "consecutiveFailures": .int(consecutivePollFailures + 1)]
            )
            presentLoadFailure(kind: .error, message: error.localizedDescription, silent: silent)
        }
    }

    private func presentLoadFailure(kind: ChatFeedbackKind, message: String, silent: Bool) {
        consecutivePollFailures += 1
        pollingDriver.consecutiveFailures = consecutivePollFailures
        if silent {
            if transientBanner?.message == message || dismissedLoadErrorMessage == message {
                errorMessage = message
                return
            }
            // 不覆盖用户尚未确认的发消息错误 Toast
            if let existing = transientBanner, existing.origin != .load && existing.kind == .error {
                return
            }
        }
        presentFeedback(kind: kind, origin: .load, message: message, autoDismissSeconds: nil)
    }

    private struct ThreadDraftRestoreSnapshot {
        let text: String
        let slash: LeadingSlashCommand
        let attachments: [DraftAttachment]
    }

    @discardableResult
    public func sendDraft() async -> Bool {
        guard !isSending else { return false }
        guard isControlRole else {
            presentFeedback(kind: .error, origin: .send, message: "当前设备为只读观战模式，无法发送消息。", autoDismissSeconds: nil)
            return false
        }
        guard !inputDisabled else {
            presentFeedback(kind: .error, origin: .send, message: "当前子线程暂时无法接收消息。", autoDismissSeconds: nil)
            return false
        }
        let text = composedDraftMessage
        let attachmentsSnapshot = draftAttachments
        guard !text.isEmpty || !attachmentsSnapshot.isEmpty else { return false }

        let restoreSnapshot = ThreadDraftRestoreSnapshot(
            text: composerText,
            slash: selectedSlashCommand,
            attachments: attachmentsSnapshot
        )

        let uploadDTOs: [RemoteAttachmentUploadDTO]?
        do {
            uploadDTOs = attachmentsSnapshot.isEmpty ? nil : try AttachmentPayloadBuilder.buildUploadDTOs(from: attachmentsSnapshot)
        } catch {
            presentFeedback(kind: .error, origin: .attachment, message: error.localizedDescription, autoDismissSeconds: nil)
            return false
        }

        let targetScopeId = "\(coordinatorId)::\(threadId)"
        let reqId = await idempotencyManager.resolveClientRequestId(
            hostId: host.id,
            coordinatorId: targetScopeId,
            message: text,
            attachmentDigests: attachmentsSnapshot.map(\.sha256Digest)
        )

        isSending = true
        errorMessage = nil
        statusMessage = nil
        if transientBanner?.kind == .error {
            transientBanner = nil
        }
        defer { isSending = false }

        let now = Date()
        let wasBusyAtSend = isLiveRunning || !optimisticMessages.isEmpty
        optimisticBaselinesById[reqId] = ChatOptimisticHelper.buildBaseline(
            from: messages,
            wasRunningAtSend: wasBusyAtSend
        )
        optimisticMessages.removeAll { $0.id == reqId }
        for att in attachmentsSnapshot where att.category == .image {
            LocalThumbnailCache.shared.warm(forKey: att.sha256Digest, thumbnailData: att.previewImageData)
        }
        let attachmentPreviews = attachmentsSnapshot.map {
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
                id: reqId,
                text: text,
                attachments: attachmentPreviews,
                createdAt: now,
                status: .sending
            )
        )
        composerText = ""
        selectedSlashCommand = .none
        draftAttachments = []
        forceScrollToBottomToken += 1
        refreshActivityStartedAt(now: now)
        pollingDriver.noteSendActivity(now: now)

        let req = ThreadSendRequest(
            scopeKey: scopeKey,
            threadId: threadId,
            conversationId: conversationId.isEmpty ? nil : conversationId,
            text: text,
            attachments: uploadDTOs,
            clientRequestId: reqId
        )

        do {
            let res = try await client.sendThreadMessage(host: host, request: req)
            diagnosticsStore.record(
                level: .info,
                category: .chat,
                event: "thread_send_ok",
                routeTemplate: "/_r/api/v1/thread/send",
                method: "POST",
                hostOrigin: host.origin,
                meta: [
                    "attachmentCount": .int(attachmentsSnapshot.count),
                    "idempotentReplay": .bool(res.idempotentReplay ?? false),
                ]
            )
            await idempotencyManager.markDelivered(hostId: host.id, coordinatorId: targetScopeId)
            if let idx = optimisticMessages.firstIndex(where: { $0.id == reqId }) {
                optimisticMessages[idx].status = .deliveredAwaitingFlush
            }
            pollingDriver.noteSendActivity()
            refreshActivityStartedAt()
            if res.idempotentReplay == true {
                presentFeedback(
                    kind: .success,
                    origin: .send,
                    message: "子线程已确认接收（幂等校验通过）。",
                    autoDismissSeconds: 3,
                    haptic: true
                )
            }
            await loadMessages(silent: true, forceFull: true)
            return true
        } catch is CancellationError {
            rollbackFailedOptimisticMessage(id: reqId, restoreDraft: restoreSnapshot)
            return false
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            rollbackFailedOptimisticMessage(id: reqId, restoreDraft: restoreSnapshot)
            return false
        } catch let err as APTRemoteError {
            rollbackFailedOptimisticMessage(id: reqId, restoreDraft: restoreSnapshot)
            guard !Task.isCancelled else { return false }
            diagnosticsStore.record(
                level: .error,
                category: .chat,
                event: "thread_send_failed",
                routeTemplate: "/_r/api/v1/thread/send",
                method: "POST",
                errorCode: err.diagnosticCode,
                hostOrigin: host.origin,
                meta: ["attachmentCount": .int(attachmentsSnapshot.count)]
            )
            if case .unauthorized(_, let msg) = err {
                handleUnauthorized(message: msg)
            }
            if err.isUnsupportedEndpoint404 {
                self.isUnsupportedLegacyHost = true
                presentFeedback(
                    kind: .warning,
                    origin: .send,
                    message: err.friendlyV2FeatureMessage(featureName: "子线程消息发送", apiRevision: host.apiRevision),
                    autoDismissSeconds: nil,
                    haptic: true
                )
            } else if case .idempotencyConflict(_, let msg) = err {
                await idempotencyManager.invalidateOnConflict(hostId: host.id, coordinatorId: targetScopeId)
                presentFeedback(
                    kind: .error,
                    origin: .send,
                    message: msg.isEmpty ? "检测到消息正文或附件已变更，请重新点击发送以使用新请求 ID。" : msg,
                    autoDismissSeconds: nil,
                    haptic: true
                )
            } else {
                presentFeedback(kind: .error, origin: .send, message: err.localizedDescription, autoDismissSeconds: nil, haptic: true)
            }
            return false
        } catch {
            rollbackFailedOptimisticMessage(id: reqId, restoreDraft: restoreSnapshot)
            guard !Task.isCancelled else { return false }
            presentFeedback(kind: .error, origin: .send, message: error.localizedDescription, autoDismissSeconds: nil, haptic: true)
            return false
        }
    }

    private func rollbackFailedOptimisticMessage(id: String, restoreDraft: ThreadDraftRestoreSnapshot) {
        optimisticMessages.removeAll { $0.id == id }
        optimisticBaselinesById.removeValue(forKey: id)
        if composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draftAttachments.isEmpty {
            composerText = restoreDraft.text
            selectedSlashCommand = restoreDraft.slash
            draftAttachments = restoreDraft.attachments
        }
        refreshActivityStartedAt()
    }
}

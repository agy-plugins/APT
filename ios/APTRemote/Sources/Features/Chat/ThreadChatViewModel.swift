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
    public private(set) var isLoading: Bool = false
    public private(set) var isSending: Bool = false
    public private(set) var isCanceling: Bool = false
    public private(set) var isUnsupportedLegacyHost: Bool = false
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

    public init(
        host: HostProfile,
        scopeKey: String,
        coordinatorId: String,
        threadId: String,
        titleHint: String,
        initialLsOnline: Bool = true,
        client: APTRemoteClientProtocol,
        idempotencyManager: IdempotencyKeyManager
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

    public var composedDraftMessage: String {
        let trimmed = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if selectedSlashCommand == .none { return trimmed }
        if trimmed.hasPrefix("/") { return trimmed }
        return "\(selectedSlashCommand.rawValue) \(trimmed)"
    }

    public func reportAttachmentError(_ message: String) {
        presentFeedback(kind: .error, message: message, autoDismissSeconds: nil)
    }

    public func dismissTransientBanner(matching id: UUID? = nil) {
        if let id, transientBanner?.id != id {
            return
        }
        transientBanner = nil
    }

    private func presentFeedback(
        kind: ChatFeedbackKind,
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
            message: message,
            autoDismissSeconds: autoDismissSeconds,
            isProgress: isProgress
        )
        if haptic {
            cancelFeedbackKind = kind
            cancelFeedbackToken += 1
        }
    }

    public func loadMessages(silent: Bool = false) async {
        if !silent {
            isLoading = true
        }
        defer { isLoading = false }

        do {
            let res = try await client.fetchThreadMessages(
                host: host,
                scopeKey: scopeKey,
                threadId: threadId,
                limit: 80
            )
            self.isUnsupportedLegacyHost = false
            self.lsOnline = res.lsOnline
            if !res.localId.isEmpty { self.localId = res.localId }
            if !res.conversationId.isEmpty { self.conversationId = res.conversationId }
            if !res.title.isEmpty { self.title = res.title }
            if !res.engine.isEmpty { self.engine = res.engine }
            self.status = res.status
            self.liveState = res.liveState
            self.messages = res.messages
            self.errorMessage = nil
            if transientBanner?.kind == .error || transientBanner?.kind == .warning {
                transientBanner = nil
            }
        } catch let err as APTRemoteError {
            if err.isUnsupportedEndpoint404 {
                self.isUnsupportedLegacyHost = true
                presentFeedback(
                    kind: .warning,
                    message: err.friendlyV2FeatureMessage(featureName: "子线程实时对话", apiRevision: host.apiRevision),
                    autoDismissSeconds: nil
                )
            } else if case .lsOffline(let msg, _) = err {
                self.lsOnline = false
                presentFeedback(kind: .error, message: msg, autoDismissSeconds: nil)
            } else {
                presentFeedback(kind: .error, message: err.localizedDescription, autoDismissSeconds: nil)
            }
        } catch {
            presentFeedback(kind: .error, message: error.localizedDescription, autoDismissSeconds: nil)
        }
    }

    @discardableResult
    public func sendDraft() async -> Bool {
        guard isControlRole else {
            presentFeedback(kind: .error, message: "当前设备为只读观战模式，无法发送消息。", autoDismissSeconds: nil)
            return false
        }
        guard !inputDisabled else {
            presentFeedback(kind: .error, message: "当前子线程暂时无法接收消息。", autoDismissSeconds: nil)
            return false
        }
        let text = composedDraftMessage
        let attachmentsSnapshot = draftAttachments
        guard !text.isEmpty || !attachmentsSnapshot.isEmpty else { return false }

        let uploadDTOs: [RemoteAttachmentUploadDTO]?
        do {
            uploadDTOs = attachmentsSnapshot.isEmpty ? nil : try AttachmentPayloadBuilder.buildUploadDTOs(from: attachmentsSnapshot)
        } catch {
            presentFeedback(kind: .error, message: error.localizedDescription, autoDismissSeconds: nil)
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
            await idempotencyManager.markDelivered(hostId: host.id, coordinatorId: targetScopeId)
            composerText = ""
            selectedSlashCommand = .none
            draftAttachments = []
            if res.idempotentReplay == true {
                presentFeedback(
                    kind: .success,
                    message: "子线程已确认接收（幂等校验通过）。",
                    autoDismissSeconds: 3,
                    haptic: true
                )
            }
            await loadMessages(silent: true)
            return true
        } catch let err as APTRemoteError {
            if err.isUnsupportedEndpoint404 {
                self.isUnsupportedLegacyHost = true
                presentFeedback(
                    kind: .warning,
                    message: err.friendlyV2FeatureMessage(featureName: "子线程消息发送", apiRevision: host.apiRevision),
                    autoDismissSeconds: nil,
                    haptic: true
                )
            } else if case .idempotencyConflict(_, let msg) = err {
                await idempotencyManager.invalidateOnConflict(hostId: host.id, coordinatorId: targetScopeId)
                presentFeedback(
                    kind: .error,
                    message: msg.isEmpty ? "检测到消息正文或附件已变更，请重新点击发送以使用新请求 ID。" : msg,
                    autoDismissSeconds: nil,
                    haptic: true
                )
            } else {
                presentFeedback(kind: .error, message: err.localizedDescription, autoDismissSeconds: nil, haptic: true)
            }
            return false
        } catch {
            presentFeedback(kind: .error, message: error.localizedDescription, autoDismissSeconds: nil, haptic: true)
            return false
        }
    }
}

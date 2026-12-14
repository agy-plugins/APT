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
    public private(set) var isUnsupportedLegacyHost: Bool = false
    public private(set) var statusMessage: String?
    public private(set) var errorMessage: String?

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
        errorMessage = message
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
        } catch let err as APTRemoteError {
            if err.isUnsupportedEndpoint404 {
                self.isUnsupportedLegacyHost = true
                self.errorMessage = err.friendlyV2FeatureMessage(featureName: "子线程实时对话", apiRevision: host.apiRevision)
            } else if case .lsOffline(let msg, _) = err {
                self.lsOnline = false
                self.errorMessage = msg
            } else {
                self.errorMessage = err.localizedDescription
            }
        } catch {
            self.errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func sendDraft() async -> Bool {
        guard isControlRole else {
            errorMessage = "当前设备为只读观战模式，无法发送消息。"
            return false
        }
        guard !inputDisabled else {
            errorMessage = "当前子线程暂时无法接收消息。"
            return false
        }
        let text = composedDraftMessage
        let attachmentsSnapshot = draftAttachments
        guard !text.isEmpty || !attachmentsSnapshot.isEmpty else { return false }

        let uploadDTOs: [RemoteAttachmentUploadDTO]?
        do {
            uploadDTOs = attachmentsSnapshot.isEmpty ? nil : try AttachmentPayloadBuilder.buildUploadDTOs(from: attachmentsSnapshot)
        } catch {
            errorMessage = error.localizedDescription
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
                statusMessage = "子线程已确认接收（幂等校验通过）。"
            }
            await loadMessages(silent: true)
            return true
        } catch let err as APTRemoteError {
            if err.isUnsupportedEndpoint404 {
                self.isUnsupportedLegacyHost = true
                self.errorMessage = err.friendlyV2FeatureMessage(featureName: "子线程消息发送", apiRevision: host.apiRevision)
            } else if case .idempotencyConflict(_, let msg) = err {
                await idempotencyManager.invalidateOnConflict(hostId: host.id, coordinatorId: targetScopeId)
                self.errorMessage = msg.isEmpty ? "检测到消息正文或附件已变更，请重新点击发送以使用新请求 ID。" : msg
            } else {
                self.errorMessage = err.localizedDescription
            }
            return false
        } catch {
            self.errorMessage = error.localizedDescription
            return false
        }
    }
}

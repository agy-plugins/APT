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
    public private(set) var sideThreads: [RemoteSideThreadDTO] = []
    public private(set) var liveState: CoordinatorLiveDTO = CoordinatorLiveDTO()
    public private(set) var waitingForUserLocked: Bool = false
    public private(set) var lsOnline: Bool
    public private(set) var activeActivity: String = ""
    public private(set) var stepCount: Int = 0
    public private(set) var isLoading: Bool = false
    public private(set) var isSending: Bool = false
    public private(set) var isCanceling: Bool = false
    public private(set) var busyConfirmation: BusyConfirmationState?
    public private(set) var uncertainSendState: UncertainSendState?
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
        projectName: String,
        initialLsOnline: Bool = true,
        client: APTRemoteClientProtocol,
        idempotencyManager: IdempotencyKeyManager
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.projectName = projectName
        self.lsOnline = initialLsOnline
        self.client = client
        self.idempotencyManager = idempotencyManager
    }

    public var isControlRole: Bool {
        host.role == .control
    }

    public var canComposeAndSend: Bool {
        isControlRole && lsOnline && !waitingForUserLocked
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

    public func loadMessages(refresh: Bool = false) async {
        isLoading = true
        defer { isLoading = false }
        do {
            let res = try await client.fetchCoordinatorMessages(
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                limit: 80,
                refresh: refresh
            )
            self.lsOnline = res.lsOnline
            self.liveState = res.liveState
            self.waitingForUserLocked = res.waitingForUserLocked || res.liveState.waitingForUserLocked
            self.activeActivity = res.activeActivity
            self.stepCount = res.stepCount
            self.items = res.items
            self.sideThreads = res.sideThreads
            if let uncertain = uncertainSendState, !uncertain.message.isEmpty {
                let normPending = IdempotencyKeyManager.normalizeMessage(uncertain.message)
                let landed = res.items.contains {
                    $0.kind == "user" && IdempotencyKeyManager.normalizeMessage($0.text ?? "") == normPending
                }
                if landed {
                    await idempotencyManager.markDelivered(hostId: host.id, coordinatorId: coordinatorId)
                    uncertainSendState = nil
                    statusMessage = "已核对总控转录：上一条消息已确认送达。"
                }
            }
        } catch let err as APTRemoteError {
            if case .lsOffline(let msg, _) = err {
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
        let message = composedDraftMessage
        let attachmentsSnapshot = draftAttachments
        guard !message.isEmpty || !attachmentsSnapshot.isEmpty else { return false }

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
            clearDraftOnSuccess: true
        )
    }

    @discardableResult
    public func confirmBusyCancelAndSend() async -> Bool {
        guard let busy = busyConfirmation else { return false }
        return await executeSend(
            message: busy.message,
            attachments: busy.attachments,
            clientRequestId: busy.clientRequestId,
            forceMode: .cancelAndSend,
            clearDraftOnSuccess: true
        )
    }

    @discardableResult
    public func confirmBusySendAnyway() async -> Bool {
        guard let busy = busyConfirmation, busy.allowsSendAnyway else {
            errorMessage = "当前总控处于明确运行态，仅支持先停再发。"
            return false
        }
        return await executeSend(
            message: busy.message,
            attachments: busy.attachments,
            clientRequestId: busy.clientRequestId,
            forceMode: .sendAnyway,
            clearDraftOnSuccess: true
        )
    }

    public func dismissBusyConfirmation() {
        busyConfirmation = nil
    }

    @discardableResult
    public func retryUncertainSendSafely() async -> Bool {
        guard let pending = uncertainSendState else { return false }
        return await executeSend(
            message: pending.message,
            attachments: pending.attachments,
            clientRequestId: pending.clientRequestId,
            forceMode: .none,
            clearDraftOnSuccess: true
        )
    }

    public func emergencyCancel(forceTree: Bool = false) async {
        guard isControlRole else { return }
        isCanceling = true
        errorMessage = nil
        statusMessage = nil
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
            waitingForUserLocked = false
            statusMessage = res.alreadyIdle ? "总控已处于空闲态。" : "已向总控发送取消指令。"
            await loadMessages(refresh: true)
        } catch let err as APTRemoteError {
            if case .lsOffline(let msg, _) = err {
                lsOnline = false
                errorMessage = msg
            } else {
                errorMessage = err.localizedDescription
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func executeSend(
        message: String,
        attachments: [DraftAttachment],
        clientRequestId: String,
        forceMode: CoordinatorForceMode,
        clearDraftOnSuccess: Bool
    ) async -> Bool {
        guard isControlRole else {
            errorMessage = "当前设备为只读观战模式，无法发送消息。"
            return false
        }
        guard !waitingForUserLocked else {
            errorMessage = "总控正在等待桌面端人工审批或确认（无远程应答接口）。"
            return false
        }

        guard message.utf8.count <= 65_536 else {
            errorMessage = "消息体积超过 64 KB（65536 字节）限制，请精简后发送。"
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
            errorMessage = error.localizedDescription
            return false
        }

        isSending = true
        errorMessage = nil
        statusMessage = nil
        defer { isSending = false }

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
            await idempotencyManager.markDelivered(hostId: host.id, coordinatorId: coordinatorId)
            busyConfirmation = nil
            uncertainSendState = nil
            if clearDraftOnSuccess {
                composerText = ""
                selectedSlashCommand = .none
                draftAttachments = []
            }
            if res.idempotentReplay == true || res.verifiedViaTranscript == true {
                statusMessage = "总控已确认接收该请求（幂等安全校验通过）。"
            }
            await loadMessages(refresh: true)
            return true
        } catch let err as APTRemoteError {
            switch err {
            case .lsOffline(let msg, _):
                self.lsOnline = false
                self.busyConfirmation = nil
                self.errorMessage = msg

            case .coordinatorWaitingForUser(let env):
                self.waitingForUserLocked = true
                if let live = env.liveState {
                    self.liveState = live
                }
                self.busyConfirmation = nil
                self.errorMessage = env.error ?? "总控正在等待桌面端人工审批或确认（无远程应答接口）。"

            case .coordinatorBusy(let env):
                let rs = env.runState ?? env.liveState?.runState ?? "UNKNOWN"
                self.busyConfirmation = BusyConfirmationState(
                    clientRequestId: clientRequestId,
                    message: message,
                    attachments: attachments,
                    runState: rs,
                    liveState: env.liveState
                )

            case .duplicateInFlight(_, let msg):
                self.statusMessage = msg.isEmpty ? "同请求正在投递中，正在刷新核对…" : msg
                await loadMessages(refresh: true)

            case .idempotencyConflict(_, let msg):
                await idempotencyManager.invalidateOnConflict(hostId: host.id, coordinatorId: coordinatorId)
                self.busyConfirmation = nil
                self.uncertainSendState = nil
                self.errorMessage = msg.isEmpty ? "检测到消息正文或附件已变更，请重新点击发送以使用新请求 ID。" : msg

            case .coordinatorSendUncertain(_, _, let msg):
                self.busyConfirmation = nil
                self.uncertainSendState = UncertainSendState(
                    clientRequestId: clientRequestId,
                    message: message,
                    attachments: attachments,
                    errorMessage: msg
                )

            case .timeout(let seconds):
                self.busyConfirmation = nil
                self.uncertainSendState = UncertainSendState(
                    clientRequestId: clientRequestId,
                    message: message,
                    attachments: attachments,
                    errorMessage: "发送请求超时（\(seconds) 秒），送达状态未确认"
                )

            case .transport(let detail):
                self.busyConfirmation = nil
                self.uncertainSendState = UncertainSendState(
                    clientRequestId: clientRequestId,
                    message: message,
                    attachments: attachments,
                    errorMessage: "网络连接中断（\(detail)），送达状态未确认"
                )

            case .serverError(let status, _, _, _) where !attachments.isEmpty && (status == 400 || status == 404 || status == 413):
                self.errorMessage = "当前宿主机 APT 桌面插件可能为旧版本（rev \(host.apiRevision)），暂不支持携带图片/文件附件发送；升级桌面插件即可解锁。"

            default:
                self.errorMessage = err.localizedDescription
            }
            return false
        } catch {
            self.errorMessage = error.localizedDescription
            return false
        }
    }
}

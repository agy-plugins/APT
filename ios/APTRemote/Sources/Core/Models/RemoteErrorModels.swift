import Foundation

public struct RemoteAPIErrorEnvelope: Decodable, Sendable, Equatable {
    public let ok: Bool?
    public let statusCode: Int?
    public let code: String?
    public let errorCode: String?
    public let error: String?
    public let recommendedAction: String?
    public let requiresDesktopApproval: Bool?
    public let runState: String?
    public let attemptsRemaining: Int?
    public let clientRequestId: String?
    public let engine: String?
    public let liveState: CoordinatorLiveDTO?
    public let currentSha256: String?
    public let verifiedDelivered: Bool?
    public let baselineAvailable: Bool?
    public let deduplicated: Bool?
    public let dossier: TaskDossierDTO?
    public let task: RemoteTaskDTO?

    public var resolvedCode: String {
        if let code, !code.isEmpty { return code }
        if let errorCode, !errorCode.isEmpty { return errorCode }
        return "unknown_error"
    }

    public init(
        ok: Bool? = false,
        statusCode: Int? = nil,
        code: String? = nil,
        errorCode: String? = nil,
        error: String? = nil,
        recommendedAction: String? = nil,
        requiresDesktopApproval: Bool? = nil,
        runState: String? = nil,
        attemptsRemaining: Int? = nil,
        clientRequestId: String? = nil,
        engine: String? = nil,
        liveState: CoordinatorLiveDTO? = nil,
        currentSha256: String? = nil,
        verifiedDelivered: Bool? = nil,
        baselineAvailable: Bool? = nil,
        deduplicated: Bool? = nil,
        dossier: TaskDossierDTO? = nil,
        task: RemoteTaskDTO? = nil
    ) {
        self.ok = ok
        self.statusCode = statusCode
        self.code = code
        self.errorCode = errorCode
        self.error = error
        self.recommendedAction = recommendedAction
        self.requiresDesktopApproval = requiresDesktopApproval
        self.runState = runState
        self.attemptsRemaining = attemptsRemaining
        self.clientRequestId = clientRequestId
        self.engine = engine
        self.liveState = liveState
        self.currentSha256 = currentSha256
        self.verifiedDelivered = verifiedDelivered
        self.baselineAvailable = baselineAvailable
        self.deduplicated = deduplicated
        self.dossier = dossier
        self.task = task
    }
}

public enum APTRemoteError: Error, Sendable, Equatable, LocalizedError {
    case invalidOrigin(String)
    case invalidPairingInput(String)
    case missingToken(UUID)
    case invalidTokenFormat
    case timeout(seconds: Int)
    case transport(String)
    case decodingFailed(String)
    case unauthorized(code: String, message: String)
    case forbiddenReadonly(message: String)
    case forbidden(code: String, message: String)
    case shortCodeLocked(message: String)
    case rateLimited(retryAfterSec: Int, message: String)
    case lsOffline(message: String, engine: String?)
    case coordinatorWaitingForUser(envelope: RemoteAPIErrorEnvelope)
    case coordinatorBusy(envelope: RemoteAPIErrorEnvelope)
    case duplicateInFlight(clientRequestId: String, message: String)
    case idempotencyConflict(clientRequestId: String, message: String)
    case dossierConflict(currentSha256: String?, dossier: TaskDossierDTO?, task: RemoteTaskDTO?, message: String)
    case coordinatorSendUncertain(statusCode: Int, verifiedDelivered: Bool, message: String)
    case serverError(statusCode: Int, code: String, message: String, envelope: RemoteAPIErrorEnvelope?)

    public var errorDescription: String? {
        switch self {
        case .invalidOrigin(let detail):
            return "宿主机地址不符合安全策略：\(detail)"
        case .invalidPairingInput(let detail):
            return "配对信息无效：\(detail)"
        case .missingToken:
            return "未在 Keychain 中找到该宿主机的访问令牌，请重新配对。"
        case .invalidTokenFormat:
            return "访问令牌格式不合法（需满足 aptr_ 安全前缀规范）。"
        case .timeout(let seconds):
            return "请求超时（\(seconds) 秒）"
        case .transport(let detail):
            return "网络连接失败：\(detail)"
        case .decodingFailed(let detail):
            return "响应数据解析失败：\(detail)"
        case .unauthorized(_, let message):
            return message.isEmpty ? "授权已失效或过期，请重新扫码配对。" : message
        case .forbiddenReadonly(let message):
            return message.isEmpty ? "当前设备为只读观战模式，无法执行写操作。" : message
        case .forbidden(_, let message):
            return message.isEmpty ? "网关拒绝访问该操作。" : message
        case .shortCodeLocked(let message):
            return message.isEmpty ? "短码已因连续错误被锁定，扫描二维码仍可继续配对。" : message
        case .rateLimited(let retryAfterSec, _):
            return "请求过于频繁，将于 \(retryAfterSec) 秒后自动恢复。"
        case .lsOffline(let message, _):
            return message.isEmpty ? "桌面端 Antigravity Language Server 未运行。" : message
        case .coordinatorWaitingForUser(let env):
            return env.error ?? "总控正在等待桌面端人工审批或确认（无远程应答接口）。"
        case .coordinatorBusy(let env):
            return env.error ?? "总控当前正忙，请确认是否先停止当前回合后再发送。"
        case .duplicateInFlight(_, let message):
            return message.isEmpty ? "相同请求正在投递中，请稍候核对。" : message
        case .idempotencyConflict(_, let message):
            return message.isEmpty ? "检测到消息正文已变更，已重新签发请求标识，请重新确认发送。" : message
        case .dossierConflict(_, _, _, let message):
            return message.isEmpty ? "任务档案在磁盘上已发生更新，已刷新最新校验基线。" : message
        case .coordinatorSendUncertain(_, _, let message):
            return message.isEmpty ? "发送超时且尚未确认是否写入总控，请使用安全重试或刷新核对。" : message
        case .serverError(let statusCode, let code, let message, _):
            return message.isEmpty ? "服务端错误（HTTP \(statusCode) / \(code)）" : message
        }
    }

    public var isUnsupportedEndpoint404: Bool {
        if case .serverError(let statusCode, _, _, _) = self {
            return statusCode == 404
        }
        return false
    }

    public func friendlyV2FeatureMessage(featureName: String, apiRevision: Int? = nil) -> String {
        if isUnsupportedEndpoint404 {
            let revSuffix = apiRevision.map { "（当前 rev \($0)）" } ?? ""
            return "当前宿主机 APT 桌面插件版本较低\(revSuffix)，暂不支持「\(featureName)」，升级桌面端 APT 插件后即可自动解锁。"
        }
        return localizedDescription
    }
}

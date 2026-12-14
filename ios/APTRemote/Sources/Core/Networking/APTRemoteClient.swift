import Foundation

public struct RawHTTPBridgeResponse: Sendable, Equatable {
    public let status: Int
    public let statusText: String
    public let headers: [String: String]
    public let bodyData: Data

    public init(status: Int, statusText: String = "", headers: [String: String] = [:], bodyData: Data) {
        self.status = status
        self.statusText = statusText
        self.headers = headers
        self.bodyData = bodyData
    }
}

public protocol APTRemoteClientProtocol: Sendable {
    func health(origin: URL, hostId: UUID?) async throws -> HealthResponse
    func redeemPairing(origin: URL, request: RedeemPairingRequest) async throws -> RedeemPairingResponse
    func fetchSession(host: HostProfile) async throws -> SessionResponse
    func fetchDevices(host: HostProfile) async throws -> DevicesResponse
    func revokeDevice(host: HostProfile, request: RevokeDeviceRequest) async throws -> RevokeDeviceResponse
    func fetchSummary(host: HostProfile) async throws -> HostSummaryResponse
    func fetchProjects(host: HostProfile, activeCoordinatorId: String?) async throws -> ProjectsResponse
    func fetchDecisions(host: HostProfile, scopeKey: String?, coordinatorId: String?) async throws -> DecisionsResponse
    func resolveDecision(host: HostProfile, request: DecisionResolveRequest) async throws -> DecisionResolveResponse
    func fetchTasks(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String?,
        status: String?,
        includeArchived: Bool,
        includeThreads: Bool,
        taskId: String?
    ) async throws -> TasksListResponse
    func dispatchThread(host: HostProfile, request: DispatchThreadRequest) async throws -> DispatchThreadResponse
    func advanceTodos(host: HostProfile, request: TodoAdvanceRequest) async throws -> TodoAdvanceResponse
    func fetchCoordinatorMessages(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String,
        limit: Int,
        refresh: Bool,
        sinceStamp: String?
    ) async throws -> CoordinatorMessagesResponse
    func sendCoordinatorMessage(host: HostProfile, request: CoordinatorSendRequest) async throws -> CoordinatorSendResponse
    func cancelCoordinator(host: HostProfile, request: CoordinatorCancelRequest) async throws -> CoordinatorCancelResponse
    func fetchThreadMessages(
        host: HostProfile,
        scopeKey: String,
        threadId: String,
        limit: Int,
        sinceStamp: String?
    ) async throws -> ThreadMessagesResponse
    func sendThreadMessage(host: HostProfile, request: ThreadSendRequest) async throws -> ThreadSendResponse
    func fetchFilesList(host: HostProfile, scopeKey: String, uri: String?) async throws -> FilesListResponse
    func fetchStreamFileData(
        host: HostProfile,
        scopeKey: String,
        uri: String,
        maxBytes: Int
    ) async throws -> (data: Data, mimeType: String?)
    func fetchTaskDossier(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String?,
        taskId: String
    ) async throws -> TaskDossierResponse
    func performTaskAction(host: HostProfile, request: TaskActionRequest) async throws -> TaskActionResponse
    func performTaskDossierAction(host: HostProfile, request: TaskDossierActionRequest) async throws -> TaskDossierActionResponse
    func uploadClientDiagnostics(host: HostProfile, payloadData: Data) async throws -> ClientDiagnosticsUploadResponse
    func proxyRawRequest(
        host: HostProfile,
        relativePathAndQuery: String,
        method: String,
        headers: [String: String],
        bodyData: Data?
    ) async throws -> RawHTTPBridgeResponse
}

public extension APTRemoteClientProtocol {
    func fetchCoordinatorMessages(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String,
        limit: Int = 50,
        refresh: Bool = false
    ) async throws -> CoordinatorMessagesResponse {
        try await fetchCoordinatorMessages(
            host: host,
            scopeKey: scopeKey,
            coordinatorId: coordinatorId,
            limit: limit,
            refresh: refresh,
            sinceStamp: nil
        )
    }

    func fetchThreadMessages(
        host: HostProfile,
        scopeKey: String,
        threadId: String,
        limit: Int = 80
    ) async throws -> ThreadMessagesResponse {
        try await fetchThreadMessages(
            host: host,
            scopeKey: scopeKey,
            threadId: threadId,
            limit: limit,
            sinceStamp: nil
        )
    }
}

public final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    public override init() {
        super.init()
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

public actor APTRemoteClient: APTRemoteClientProtocol {
    private static let bridgeAllowedRequestHeaders: Set<String> = [
        "accept",
        "content-type",
        "if-none-match",
    ]
    private static let coordinatorSendMaxBytes = 65_536

    private let session: URLSession
    private let sessionDelegate: NoRedirectSessionDelegate
    private let tokenVault: TokenVaultProtocol
    private let requestTimeoutSec: TimeInterval
    private let diagnosticsStore: ClientDiagnosticsStore

    public init(
        tokenVault: TokenVaultProtocol = KeychainTokenVault(),
        session: URLSession? = nil,
        requestTimeoutSec: TimeInterval = 12,
        diagnosticsStore: ClientDiagnosticsStore = .shared
    ) {
        self.tokenVault = tokenVault
        self.requestTimeoutSec = requestTimeoutSec
        self.diagnosticsStore = diagnosticsStore
        let noRedirectDelegate = NoRedirectSessionDelegate()
        self.sessionDelegate = noRedirectDelegate
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            config.urlCache = nil
            // Session 基线请求超时覆盖最坏 /coordinator/send 35s 窗口，普通请求由单次 URLRequest.timeoutInterval(12s) 约束
            config.timeoutIntervalForRequest = max(35, requestTimeoutSec)
            config.timeoutIntervalForResource = max(35, requestTimeoutSec * 3)
            self.session = URLSession(configuration: config, delegate: noRedirectDelegate, delegateQueue: nil)
        }
    }

    // MARK: - 1. GET /_r/api/v1/health
    public func health(origin: URL, hostId: UUID?) async throws -> HealthResponse {
        let validOrigin = try OriginSecurityPolicy.validateOrigin(
            OriginSecurityPolicy.canonicalOriginString(origin)
        )
        var token: String?
        if let hostId {
            token = try? tokenVault.loadToken(for: hostId)
        }
        return try await sendJSON(
            originURL: validOrigin,
            path: "/_r/api/v1/health",
            method: "GET",
            queryItems: nil,
            bearerToken: token,
            bodyData: nil
        )
    }

    // MARK: - 2. POST /_r/api/v1/auth/redeem
    public func redeemPairing(origin: URL, request: RedeemPairingRequest) async throws -> RedeemPairingResponse {
        let validOrigin = try OriginSecurityPolicy.validateOrigin(
            OriginSecurityPolicy.canonicalOriginString(origin)
        )
        let body = try encodeStrictJSON(request)
        return try await sendJSON(
            originURL: validOrigin,
            path: "/_r/api/v1/auth/redeem",
            method: "POST",
            queryItems: nil,
            bearerToken: nil,
            bodyData: body
        )
    }

    // MARK: - 3. GET /_r/api/v1/auth/session
    public func fetchSession(host: HostProfile) async throws -> SessionResponse {
        try await authenticatedGet(host: host, path: "/_r/api/v1/auth/session")
    }

    // MARK: - 4. GET /_r/api/v1/auth/devices
    public func fetchDevices(host: HostProfile) async throws -> DevicesResponse {
        try await authenticatedGet(host: host, path: "/_r/api/v1/auth/devices")
    }

    // MARK: - 5. POST /_r/api/v1/auth/revoke
    public func revokeDevice(host: HostProfile, request: RevokeDeviceRequest) async throws -> RevokeDeviceResponse {
        try await authenticatedPost(host: host, path: "/_r/api/v1/auth/revoke", body: request)
    }

    // MARK: - 6. GET /_r/api/v1/summary
    public func fetchSummary(host: HostProfile) async throws -> HostSummaryResponse {
        try await authenticatedGet(host: host, path: "/_r/api/v1/summary")
    }

    // MARK: - 7. GET /_r/api/v1/projects
    public func fetchProjects(host: HostProfile, activeCoordinatorId: String?) async throws -> ProjectsResponse {
        var items: [URLQueryItem] = []
        if let activeCoordinatorId, !activeCoordinatorId.isEmpty {
            items.append(URLQueryItem(name: "activeCoordinatorId", value: activeCoordinatorId))
        }
        return try await authenticatedGet(
            host: host,
            path: "/_r/api/v1/projects",
            queryItems: items.isEmpty ? nil : items
        )
    }

    // MARK: - 8. GET /_r/api/v1/decisions
    public func fetchDecisions(host: HostProfile, scopeKey: String?, coordinatorId: String?) async throws -> DecisionsResponse {
        let items = buildScopeQueryItems(scopeKey: scopeKey, coordinatorId: coordinatorId)
        return try await authenticatedGet(
            host: host,
            path: "/_r/api/v1/decisions",
            queryItems: items.isEmpty ? nil : items
        )
    }

    // MARK: - 9. POST /_r/api/v1/decisions/resolve
    public func resolveDecision(host: HostProfile, request: DecisionResolveRequest) async throws -> DecisionResolveResponse {
        try await authenticatedPost(host: host, path: "/_r/api/v1/decisions/resolve", body: request)
    }

    // MARK: - 10. GET /_r/api/v1/tasks
    public func fetchTasks(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String?,
        status: String?,
        includeArchived: Bool,
        includeThreads: Bool,
        taskId: String?
    ) async throws -> TasksListResponse {
        var items = buildScopeQueryItems(scopeKey: scopeKey, coordinatorId: coordinatorId)
        if let status, !status.isEmpty {
            items.append(URLQueryItem(name: "status", value: status))
        }
        items.append(URLQueryItem(name: "includeArchived", value: includeArchived ? "1" : "0"))
        items.append(URLQueryItem(name: "includeThreads", value: includeThreads ? "1" : "0"))
        if let taskId, !taskId.isEmpty {
            items.append(URLQueryItem(name: "taskId", value: taskId))
        }
        return try await authenticatedGet(host: host, path: "/_r/api/v1/tasks", queryItems: items)
    }

    // MARK: - 11. POST /_r/api/v1/dispatch
    public func dispatchThread(host: HostProfile, request: DispatchThreadRequest) async throws -> DispatchThreadResponse {
        try await authenticatedPost(host: host, path: "/_r/api/v1/dispatch", body: request)
    }

    // MARK: - 12. POST /_r/api/v1/todos/advance
    public func advanceTodos(host: HostProfile, request: TodoAdvanceRequest) async throws -> TodoAdvanceResponse {
        try await authenticatedPost(host: host, path: "/_r/api/v1/todos/advance", body: request)
    }

    // MARK: - 13. GET /_r/api/v1/coordinator/messages
    public func fetchCoordinatorMessages(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String,
        limit: Int = 50,
        refresh: Bool = false,
        sinceStamp: String?
    ) async throws -> CoordinatorMessagesResponse {
        var items = buildScopeQueryItems(scopeKey: scopeKey, coordinatorId: coordinatorId)
        items.append(URLQueryItem(name: "limit", value: String(min(200, max(1, limit)))))
        items.append(URLQueryItem(name: "compact", value: "1"))
        if refresh {
            items.append(URLQueryItem(name: "refresh", value: "1"))
        }
        if let sinceStamp, !sinceStamp.isEmpty {
            items.append(URLQueryItem(name: "sinceStamp", value: sinceStamp))
        }
        return try await authenticatedGet(host: host, path: "/_r/api/v1/coordinator/messages", queryItems: items)
    }

    // MARK: - 14. POST /_r/api/v1/coordinator/send
    public func sendCoordinatorMessage(host: HostProfile, request: CoordinatorSendRequest) async throws -> CoordinatorSendResponse {
        guard request.message.utf8.count <= Self.coordinatorSendMaxBytes else {
            throw APTRemoteError.serverError(
                statusCode: 400,
                code: "message_too_large",
                message: "消息体积超过 64 KB（65536 字节）限制，请精简后发送。",
                envelope: nil
            )
        }
        let hasAttachments = !(request.attachments ?? []).isEmpty
        if let attachments = request.attachments, attachments.count > AttachmentPayloadBuilder.maxAttachmentCount {
            throw APTRemoteError.serverError(
                statusCode: 400,
                code: "too_many_attachments",
                message: "单次最多附加 \(AttachmentPayloadBuilder.maxAttachmentCount) 个文件。",
                envelope: nil
            )
        }
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        guard let token = try tokenVault.loadToken(for: host.id) else {
            throw APTRemoteError.missingToken(host.id)
        }
        let bodyData = try encodeStrictJSON(request)
        if bodyData.count > AttachmentPayloadBuilder.maxRequestBodyBytes {
            throw APTRemoteError.serverError(
                statusCode: 413,
                code: "payload_too_large",
                message: "发送内容与附件总请求体超过 12 MB 上限，请精简后重试。",
                envelope: nil
            )
        }
        return try await sendJSON(
            originURL: originURL,
            path: "/_r/api/v1/coordinator/send",
            method: "POST",
            queryItems: nil,
            bearerToken: token,
            bodyData: bodyData,
            timeoutOverride: hasAttachments ? max(45, requestTimeoutSec) : max(35, requestTimeoutSec)
        )
    }

    // MARK: - 15. POST /_r/api/v1/coordinator/cancel
    public func cancelCoordinator(host: HostProfile, request: CoordinatorCancelRequest) async throws -> CoordinatorCancelResponse {
        try await authenticatedPost(host: host, path: "/_r/api/v1/coordinator/cancel", body: request)
    }

    // MARK: - 15b. GET /_r/api/v1/thread/messages
    public func fetchThreadMessages(
        host: HostProfile,
        scopeKey: String,
        threadId: String,
        limit: Int = 80,
        sinceStamp: String?
    ) async throws -> ThreadMessagesResponse {
        var items: [URLQueryItem] = [
            URLQueryItem(name: "scopeKey", value: scopeKey),
            URLQueryItem(name: "threadId", value: threadId),
            URLQueryItem(name: "limit", value: String(min(200, max(1, limit)))),
            URLQueryItem(name: "compact", value: "1"),
        ]
        if let sinceStamp, !sinceStamp.isEmpty {
            items.append(URLQueryItem(name: "sinceStamp", value: sinceStamp))
        }
        return try await authenticatedGet(host: host, path: "/_r/api/v1/thread/messages", queryItems: items)
    }

    // MARK: - 15c. POST /_r/api/v1/thread/send
    public func sendThreadMessage(host: HostProfile, request: ThreadSendRequest) async throws -> ThreadSendResponse {
        guard request.text.utf8.count <= Self.coordinatorSendMaxBytes else {
            throw APTRemoteError.serverError(
                statusCode: 400,
                code: "message_too_large",
                message: "消息体积超过 64 KB（65536 字节）限制，请精简后发送。",
                envelope: nil
            )
        }
        let hasAttachments = !(request.attachments ?? []).isEmpty
        if let attachments = request.attachments, attachments.count > AttachmentPayloadBuilder.maxAttachmentCount {
            throw APTRemoteError.serverError(
                statusCode: 400,
                code: "too_many_attachments",
                message: "单次最多附加 \(AttachmentPayloadBuilder.maxAttachmentCount) 个文件。",
                envelope: nil
            )
        }
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        guard let token = try tokenVault.loadToken(for: host.id) else {
            throw APTRemoteError.missingToken(host.id)
        }
        let bodyData = try encodeStrictJSON(request)
        if bodyData.count > AttachmentPayloadBuilder.maxRequestBodyBytes {
            throw APTRemoteError.serverError(
                statusCode: 413,
                code: "payload_too_large",
                message: "发送内容与附件总请求体超过 12 MB 上限，请精简后重试。",
                envelope: nil
            )
        }
        return try await sendJSON(
            originURL: originURL,
            path: "/_r/api/v1/thread/send",
            method: "POST",
            queryItems: nil,
            bearerToken: token,
            bodyData: bodyData,
            timeoutOverride: hasAttachments ? max(45, requestTimeoutSec) : max(35, requestTimeoutSec)
        )
    }

    // MARK: - 15d. GET /_r/api/v1/files/list
    public func fetchFilesList(host: HostProfile, scopeKey: String, uri: String? = nil) async throws -> FilesListResponse {
        var items = [URLQueryItem(name: "scopeKey", value: scopeKey)]
        if let uri, !uri.isEmpty {
            items.append(URLQueryItem(name: "uri", value: uri))
        }
        return try await authenticatedGet(host: host, path: "/_r/api/v1/files/list", queryItems: items)
    }

    // MARK: - 15e. GET /_r/api/v1/files/stream
    public func fetchStreamFileData(
        host: HostProfile,
        scopeKey: String,
        uri: String,
        maxBytes: Int = 24 * 1024 * 1024
    ) async throws -> (data: Data, mimeType: String?) {
        let streamURL = try HostFileStreamURLBuilder.buildStreamURL(host: host, scopeKey: scopeKey, uri: uri)
        guard let token = try tokenVault.loadToken(for: host.id), !token.isEmpty else {
            throw APTRemoteError.missingToken(host.id)
        }
        HostFileStreamURLBuilder.assertNoTokenLeak(in: streamURL, token: token)

        let effectiveTimeout = max(30, requestTimeoutSec)
        var req = URLRequest(url: streamURL, timeoutInterval: effectiveTimeout)
        req.httpMethod = "GET"
        req.setValue("ios", forHTTPHeaderField: "X-APT-Remote-Client")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let streamConfig = (session.configuration.copy() as? URLSessionConfiguration) ?? URLSessionConfiguration.ephemeral
        streamConfig.timeoutIntervalForRequest = effectiveTimeout
        let transfer = BoundedStreamTransferBox(maxBytes: maxBytes, configuration: streamConfig)
        let startedAt = ContinuousClock.now
        let hostHash = DiagnosticScrubber.hostHash(for: streamURL.absoluteString)

        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    transfer.start(request: req, continuation: continuation)
                }
            } onCancel: {
                transfer.cancel()
            }
        } catch let aptErr as APTRemoteError {
            diagnosticsStore.record(
                level: .error,
                category: .stream,
                event: "file_stream_error",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                durationMs: Self.elapsedMilliseconds(since: startedAt),
                errorCode: aptErr.diagnosticCode,
                hostHash: hostHash
            )
            throw aptErr
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlErr as URLError {
            if urlErr.code == .cancelled {
                throw CancellationError()
            }
            let durationMs = Self.elapsedMilliseconds(since: startedAt)
            if urlErr.code == .timedOut {
                diagnosticsStore.record(
                    level: .warn,
                    category: .stream,
                    event: "file_stream_timeout",
                    routeTemplate: "/_r/api/v1/files/stream",
                    method: "GET",
                    durationMs: durationMs,
                    errorCode: "timeout",
                    hostHash: hostHash
                )
                throw APTRemoteError.timeout(seconds: Int(effectiveTimeout))
            }
            diagnosticsStore.record(
                level: .error,
                category: .stream,
                event: "file_stream_transport_error",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                durationMs: durationMs,
                errorCode: "url_err_\(urlErr.code.rawValue)",
                hostHash: hostHash
            )
            throw APTRemoteError.transport(urlErr.localizedDescription)
        } catch {
            diagnosticsStore.record(
                level: .error,
                category: .stream,
                event: "file_stream_transport_error",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                durationMs: Self.elapsedMilliseconds(since: startedAt),
                errorCode: "transport_error",
                hostHash: hostHash
            )
            throw APTRemoteError.transport(error.localizedDescription)
        }

        let durationMs = Self.elapsedMilliseconds(since: startedAt)
        guard let http = response as? HTTPURLResponse else {
            diagnosticsStore.record(
                level: .error,
                category: .stream,
                event: "file_stream_invalid_response",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                durationMs: durationMs,
                errorCode: "non_http_response",
                hostHash: hostHash
            )
            throw APTRemoteError.transport("非 HTTP 响应")
        }
        if (300...399).contains(http.statusCode) {
            diagnosticsStore.record(
                level: .error,
                category: .stream,
                event: "file_stream_redirect_blocked",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                httpStatus: http.statusCode,
                durationMs: durationMs,
                errorCode: "redirect_forbidden",
                hostHash: hostHash
            )
            throw APTRemoteError.forbidden(code: "redirect_forbidden", message: "服务端重定向已被安全策略拦截")
        }
        guard (200...299).contains(http.statusCode) else {
            let mapped = mapErrorResponse(statusCode: http.statusCode, headers: http.allHeaderFields, data: data)
            diagnosticsStore.record(
                level: .error,
                category: .stream,
                event: "file_stream_http_error",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                httpStatus: http.statusCode,
                durationMs: durationMs,
                errorCode: mapped.diagnosticCode,
                hostHash: hostHash
            )
            throw mapped
        }
        guard data.count <= maxBytes else {
            diagnosticsStore.record(
                level: .warn,
                category: .stream,
                event: "file_stream_too_large",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                httpStatus: 413,
                durationMs: durationMs,
                errorCode: "stream_too_large",
                hostHash: hostHash
            )
            throw APTRemoteError.serverError(
                statusCode: 413,
                code: "stream_too_large",
                message: "文件体积超过在线预览上限（\(maxBytes / (1024 * 1024)) MB），请尝试视频流式播放或桌面端查看。",
                envelope: nil
            )
        }
        if durationMs >= 1500 {
            diagnosticsStore.record(
                level: .warn,
                category: .stream,
                event: "file_stream_slow",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                httpStatus: http.statusCode,
                durationMs: durationMs,
                hostHash: hostHash,
                meta: ["bytes": .int(data.count)]
            )
        }
        let contentType = http.value(forHTTPHeaderField: "Content-Type")
        return (data, contentType)
    }

    // MARK: - 16. GET /_r/api/v1/tasks/dossier
    public func fetchTaskDossier(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String?,
        taskId: String
    ) async throws -> TaskDossierResponse {
        var items = buildScopeQueryItems(scopeKey: scopeKey, coordinatorId: coordinatorId)
        items.append(URLQueryItem(name: "taskId", value: taskId))
        return try await authenticatedGet(host: host, path: "/_r/api/v1/tasks/dossier", queryItems: items)
    }

    // MARK: - 17. POST /_r/api/v1/tasks/action
    public func performTaskAction(host: HostProfile, request: TaskActionRequest) async throws -> TaskActionResponse {
        try await authenticatedPost(host: host, path: "/_r/api/v1/tasks/action", body: request)
    }

    // MARK: - 18. POST /_r/api/v1/tasks/dossier/action
    public func performTaskDossierAction(host: HostProfile, request: TaskDossierActionRequest) async throws -> TaskDossierActionResponse {
        try await authenticatedPost(host: host, path: "/_r/api/v1/tasks/dossier/action", body: request)
    }

    // MARK: - 18b. POST /_r/api/v1/diagnostics/client-logs
    /// 上报端侧脱敏诊断日志；严禁自动重试或触发递归诊断埋点。
    public func uploadClientDiagnostics(host: HostProfile, payloadData: Data) async throws -> ClientDiagnosticsUploadResponse {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        guard let token = try tokenVault.loadToken(for: host.id) else {
            throw APTRemoteError.missingToken(host.id)
        }
        return try await sendJSON(
            originURL: originURL,
            path: "/_r/api/v1/diagnostics/client-logs",
            method: "POST",
            queryItems: nil,
            bearerToken: token,
            bodyData: payloadData,
            timeoutOverride: max(15, requestTimeoutSec),
            recordDiagnostics: false
        )
    }

    // MARK: - 19. WKWebView 原生代发桥（零明文令牌入 JS）
    public func proxyRawRequest(
        host: HostProfile,
        relativePathAndQuery: String,
        method: String,
        headers: [String: String],
        bodyData: Data?
    ) async throws -> RawHTTPBridgeResponse {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        guard let token = try tokenVault.loadToken(for: host.id) else {
            throw APTRemoteError.missingToken(host.id)
        }
        guard relativePathAndQuery.hasPrefix("/") && !relativePathAndQuery.hasPrefix("//") else {
            throw APTRemoteError.forbidden(code: "invalid_bridge_path", message: "仅允许同源相对路径请求")
        }
        let upperMethod = method.uppercased()
        guard let url = URL(string: relativePathAndQuery, relativeTo: originURL)?.absoluteURL else {
            throw APTRemoteError.invalidOrigin("无法构造桥接请求 URL")
        }
        guard OriginSecurityPolicy.sameOrigin(url, originURL) else {
            throw APTRemoteError.forbidden(code: "cross_origin_forbidden", message: "严禁跨源代发请求")
        }
        // 写请求禁传 URL Query（遵循 gateway.mjs 护栏）
        if upperMethod != "GET" && upperMethod != "HEAD" {
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            if let qi = comps?.queryItems, !qi.isEmpty {
                throw APTRemoteError.forbidden(code: "query_override_forbidden", message: "写请求禁止 URL Query 参数")
            }
        }

        var req = URLRequest(url: url, timeoutInterval: requestTimeoutSec)
        req.httpMethod = upperMethod
        for (k, v) in headers {
            let lower = k.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard Self.bridgeAllowedRequestHeaders.contains(lower) else {
                continue
            }
            req.setValue(v, forHTTPHeaderField: lower == "content-type" ? "Content-Type" : (lower == "if-none-match" ? "If-None-Match" : "Accept"))
        }
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("ios", forHTTPHeaderField: "X-APT-Remote-Client")
        if upperMethod != "GET" && upperMethod != "HEAD" {
            if req.value(forHTTPHeaderField: "Content-Type") == nil {
                req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            }
            req.httpBody = bodyData ?? Data("{}".utf8)
        }

        let startedAt = ContinuousClock.now
        let routeTemplate = DiagnosticScrubber.normalizeRouteTemplate(relativePathAndQuery)
        let hostHash = DiagnosticScrubber.hostHash(for: originURL.absoluteString)
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await performDataRequest(req, timeoutSeconds: requestTimeoutSec)
        } catch is CancellationError {
            throw CancellationError()
        } catch let aptErr as APTRemoteError {
            diagnosticsStore.record(
                level: .error,
                category: .network,
                event: "bridge_proxy_error",
                routeTemplate: routeTemplate,
                method: upperMethod,
                durationMs: Self.elapsedMilliseconds(since: startedAt),
                errorCode: aptErr.diagnosticCode,
                hostHash: hostHash
            )
            throw aptErr
        }
        let durationMs = Self.elapsedMilliseconds(since: startedAt)
        guard let httpResp = response as? HTTPURLResponse else {
            diagnosticsStore.record(
                level: .error,
                category: .network,
                event: "bridge_proxy_invalid_response",
                routeTemplate: routeTemplate,
                method: upperMethod,
                durationMs: durationMs,
                errorCode: "non_http_response",
                hostHash: hostHash
            )
            throw APTRemoteError.transport("非 HTTP 响应")
        }
        let status = httpResp.statusCode
        if (300...399).contains(status) {
            diagnosticsStore.record(
                level: .error,
                category: .network,
                event: "bridge_proxy_redirect_blocked",
                routeTemplate: routeTemplate,
                method: upperMethod,
                httpStatus: status,
                durationMs: durationMs,
                errorCode: "redirect_forbidden",
                hostHash: hostHash
            )
            throw APTRemoteError.forbidden(code: "redirect_forbidden", message: "服务端重定向已被安全策略拦截")
        }
        if status == 401 || status == 403 || status == 404 || status == 409 || status == 429 || status >= 500 {
            let level: DiagnosticLevel = (status == 409 || status == 429 || status == 503) ? .warn : .error
            let cat: DiagnosticCategory = (status == 401 || status == 403) ? .auth : .network
            diagnosticsStore.record(
                level: level,
                category: cat,
                event: "bridge_proxy_http_error",
                routeTemplate: routeTemplate,
                method: upperMethod,
                httpStatus: status,
                durationMs: durationMs,
                errorCode: "http_\(status)",
                hostHash: hostHash
            )
        } else if durationMs >= 1500 {
            diagnosticsStore.record(
                level: .warn,
                category: .network,
                event: "bridge_proxy_slow",
                routeTemplate: routeTemplate,
                method: upperMethod,
                httpStatus: status,
                durationMs: durationMs,
                hostHash: hostHash
            )
        }
        var respHeaders: [String: String] = [:]
        for (k, v) in httpResp.allHeaderFields {
            let lowerKey = String(describing: k).lowercased()
            if lowerKey == "set-cookie"
                || lowerKey == "set-cookie2"
                || lowerKey == "content-encoding"
                || lowerKey == "content-length"
                || lowerKey == "transfer-encoding" {
                continue
            }
            respHeaders[lowerKey] = String(describing: v)
        }
        let statusText = HTTPURLResponse.localizedString(forStatusCode: status)
        return RawHTTPBridgeResponse(status: status, statusText: statusText, headers: respHeaders, bodyData: data)
    }

    // MARK: - Internal Transport Helpers

    private func buildScopeQueryItems(scopeKey: String?, coordinatorId: String?) -> [URLQueryItem] {
        var items: [URLQueryItem] = []
        if let scopeKey, !scopeKey.isEmpty {
            items.append(URLQueryItem(name: "workspaceKey", value: scopeKey))
        }
        if let coordinatorId, !coordinatorId.isEmpty {
            items.append(URLQueryItem(name: "coordinatorId", value: coordinatorId))
        }
        return items
    }

    private func authenticatedGet<Response: Decodable & Sendable>(
        host: HostProfile,
        path: String,
        queryItems: [URLQueryItem]? = nil
    ) async throws -> Response {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        guard let token = try tokenVault.loadToken(for: host.id) else {
            throw APTRemoteError.missingToken(host.id)
        }
        return try await sendJSON(
            originURL: originURL,
            path: path,
            method: "GET",
            queryItems: queryItems,
            bearerToken: token,
            bodyData: nil
        )
    }

    private func authenticatedPost<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        host: HostProfile,
        path: String,
        body: Request,
        timeoutOverride: TimeInterval? = nil
    ) async throws -> Response {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        guard let token = try tokenVault.loadToken(for: host.id) else {
            throw APTRemoteError.missingToken(host.id)
        }
        let bodyData = try encodeStrictJSON(body)
        return try await sendJSON(
            originURL: originURL,
            path: path,
            method: "POST",
            queryItems: nil,
            bearerToken: token,
            bodyData: bodyData,
            timeoutOverride: timeoutOverride
        )
    }

    private func encodeStrictJSON<T: Encodable & Sendable>(_ value: T) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(value)
    }

    private func sendJSON<Response: Decodable & Sendable>(
        originURL: URL,
        path: String,
        method: String,
        queryItems: [URLQueryItem]?,
        bearerToken: String?,
        bodyData: Data?,
        timeoutOverride: TimeInterval? = nil,
        recordDiagnostics: Bool = true
    ) async throws -> Response {
        var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false)!
        comps.path = path
        if method != "GET" && method != "HEAD" {
            // 静态强制护栏：写请求绝不带任何 URL Query 参数
            assert(queryItems == nil, "Write requests must never include URL query parameters")
            comps.queryItems = nil
        } else {
            comps.queryItems = queryItems
        }

        guard let requestURL = comps.url else {
            throw APTRemoteError.invalidOrigin("无法构造请求路径 \(path)")
        }

        let effectiveTimeout = timeoutOverride ?? requestTimeoutSec
        var request = URLRequest(url: requestURL, timeoutInterval: effectiveTimeout)
        request.httpMethod = method
        request.setValue("ios", forHTTPHeaderField: "X-APT-Remote-Client")
        // URLSession 自动协商 Accept-Encoding: gzip, deflate 并透明解压服务端 gzip 响应
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bearerToken, !bearerToken.isEmpty {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        if method != "GET" && method != "HEAD" {
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            request.httpBody = bodyData ?? Data("{}".utf8)
        }

        let shouldRecord = recordDiagnostics && path != "/_r/api/v1/diagnostics/client-logs"
        let startedAt = ContinuousClock.now
        let routeTemplate = shouldRecord ? DiagnosticScrubber.normalizeRouteTemplate(path) : ""
        let hostHash = shouldRecord ? DiagnosticScrubber.hostHash(for: originURL.absoluteString) : ""

        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await performDataRequest(request, timeoutSeconds: effectiveTimeout)
        } catch is CancellationError {
            throw CancellationError()
        } catch let aptErr as APTRemoteError {
            if shouldRecord {
                let level: DiagnosticLevel
                let eventName: String
                if case .timeout = aptErr {
                    level = .warn
                    eventName = "http_timeout"
                } else {
                    level = .error
                    eventName = "http_transport_error"
                }
                diagnosticsStore.record(
                    level: level,
                    category: .network,
                    event: eventName,
                    routeTemplate: routeTemplate,
                    method: method,
                    durationMs: Self.elapsedMilliseconds(since: startedAt),
                    errorCode: aptErr.diagnosticCode,
                    hostHash: hostHash
                )
            }
            throw aptErr
        }

        let durationMs = Self.elapsedMilliseconds(since: startedAt)
        guard let http = response as? HTTPURLResponse else {
            if shouldRecord {
                diagnosticsStore.record(
                    level: .error,
                    category: .network,
                    event: "http_invalid_response",
                    routeTemplate: routeTemplate,
                    method: method,
                    durationMs: durationMs,
                    errorCode: "non_http_response",
                    hostHash: hostHash
                )
            }
            throw APTRemoteError.transport("非 HTTP 响应")
        }

        if (300...399).contains(http.statusCode) {
            if shouldRecord {
                diagnosticsStore.record(
                    level: .error,
                    category: .network,
                    event: "http_redirect_blocked",
                    routeTemplate: routeTemplate,
                    method: method,
                    httpStatus: http.statusCode,
                    durationMs: durationMs,
                    errorCode: "redirect_forbidden",
                    hostHash: hostHash
                )
            }
            throw APTRemoteError.forbidden(code: "redirect_forbidden", message: "服务端重定向已被安全策略拦截")
        }

        if (200...299).contains(http.statusCode) {
            do {
                let decoded = try JSONDecoder().decode(Response.self, from: data)
                if shouldRecord && durationMs >= 1500 {
                    diagnosticsStore.record(
                        level: .warn,
                        category: .network,
                        event: "http_slow_request",
                        routeTemplate: routeTemplate,
                        method: method,
                        httpStatus: http.statusCode,
                        durationMs: durationMs,
                        hostHash: hostHash
                    )
                }
                return decoded
            } catch {
                if shouldRecord {
                    diagnosticsStore.record(
                        level: .error,
                        category: .network,
                        event: "http_decode_failed",
                        routeTemplate: routeTemplate,
                        method: method,
                        httpStatus: http.statusCode,
                        durationMs: durationMs,
                        errorCode: "decoding_failed",
                        hostHash: hostHash
                    )
                }
                throw APTRemoteError.decodingFailed("\(path): \(error.localizedDescription)")
            }
        }

        let mappedError = mapErrorResponse(statusCode: http.statusCode, headers: http.allHeaderFields, data: data)
        if shouldRecord {
            let status = http.statusCode
            let level: DiagnosticLevel = (status == 409 || status == 429 || status == 503) ? .warn : .error
            let cat: DiagnosticCategory = (status == 401 || status == 403 || status == 423) ? .auth : .network
            diagnosticsStore.record(
                level: level,
                category: cat,
                event: "http_error_status",
                routeTemplate: routeTemplate,
                method: method,
                httpStatus: status,
                durationMs: durationMs,
                errorCode: mappedError.diagnosticCode,
                hostHash: hostHash
            )
        }
        throw mappedError
    }

    private static func elapsedMilliseconds(since startedAt: ContinuousClock.Instant) -> Int {
        let elapsed = startedAt.duration(to: .now)
        let ms = Int(elapsed.components.seconds * 1000)
            + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
        return min(600_000, max(0, ms))
    }

    private func performDataRequest(_ request: URLRequest, timeoutSeconds: TimeInterval) async throws -> (Data, URLResponse) {
        do {
            return try await session.data(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlErr as URLError {
            if urlErr.code == .cancelled {
                throw CancellationError()
            }
            if urlErr.code == .timedOut {
                throw APTRemoteError.timeout(seconds: Int(timeoutSeconds))
            }
            throw APTRemoteError.transport(urlErr.localizedDescription)
        } catch {
            throw APTRemoteError.transport(error.localizedDescription)
        }
    }

    private func mapErrorResponse(
        statusCode: Int,
        headers: [AnyHashable: Any],
        data: Data
    ) -> APTRemoteError {
        let envelope = try? JSONDecoder().decode(RemoteAPIErrorEnvelope.self, from: data)
        let code = envelope?.resolvedCode ?? "http_\(statusCode)"
        let message = envelope?.error ?? HTTPURLResponse.localizedString(forStatusCode: statusCode)

        switch statusCode {
        case 401:
            return .unauthorized(code: code, message: message)
        case 403:
            if code == "forbidden_readonly" {
                return .forbiddenReadonly(message: message)
            }
            return .forbidden(code: code, message: message)
        case 409:
            switch code {
            case "COORDINATOR_WAITING_FOR_USER":
                return .coordinatorWaitingForUser(
                    envelope: envelope ?? RemoteAPIErrorEnvelope(statusCode: 409, code: code, error: message, requiresDesktopApproval: true)
                )
            case "COORDINATOR_BUSY":
                return .coordinatorBusy(
                    envelope: envelope ?? RemoteAPIErrorEnvelope(statusCode: 409, code: code, error: message, recommendedAction: "cancel_and_send", runState: "UNKNOWN")
                )
            case "DUPLICATE_IN_FLIGHT":
                return .duplicateInFlight(clientRequestId: envelope?.clientRequestId ?? "", message: message)
            case "IDEMPOTENCY_KEY_CONFLICT":
                return .idempotencyConflict(clientRequestId: envelope?.clientRequestId ?? "", message: message)
            case "dossier_conflict":
                return .dossierConflict(
                    currentSha256: envelope?.currentSha256,
                    dossier: envelope?.dossier,
                    task: envelope?.task,
                    message: message
                )
            default:
                return .serverError(statusCode: statusCode, code: code, message: message, envelope: envelope)
            }
        case 423:
            return .shortCodeLocked(message: message)
        case 429:
            let retryRaw = headers.first { String(describing: $0.key).lowercased() == "retry-after" }?.value
            let retryInt = Int(String(describing: retryRaw ?? "10")) ?? 10
            return .rateLimited(retryAfterSec: max(1, retryInt), message: message)
        case 503:
            if code == "LS_OFFLINE" {
                return .lsOffline(message: message, engine: envelope?.engine)
            }
            return .serverError(statusCode: statusCode, code: code, message: message, envelope: envelope)
        case 502, 504:
            if code == "COORDINATOR_SEND_FAILED" {
                return .coordinatorSendUncertain(
                    statusCode: statusCode,
                    verifiedDelivered: envelope?.verifiedDelivered ?? false,
                    message: message
                )
            }
            return .serverError(statusCode: statusCode, code: code, message: message, envelope: envelope)
        default:
            return .serverError(statusCode: statusCode, code: code, message: message, envelope: envelope)
        }
    }
}

private final class BoundedStreamTransferBox: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    private let maxBytes: Int
    private let lock = NSLock()
    private let streamSessionConfig: URLSessionConfiguration
    private var streamSession: URLSession?
    private var task: URLSessionDataTask?
    private var continuation: CheckedContinuation<(Data, URLResponse), Error>?
    private var response: URLResponse?
    private var accumulatedData = Data()
    private var didExceedMaxBytes = false
    private var didBlockRedirect = false
    private var isCancelledBeforeStart = false
    private var isFinished = false

    init(maxBytes: Int, configuration: URLSessionConfiguration) {
        self.maxBytes = maxBytes
        self.streamSessionConfig = configuration
        super.init()
    }

    func start(request: URLRequest, continuation: CheckedContinuation<(Data, URLResponse), Error>) {
        let taskToResume: URLSessionDataTask? = lock.withLock {
            if isCancelledBeforeStart || isFinished {
                isFinished = true
                continuation.resume(throwing: CancellationError())
                return nil
            }
            self.continuation = continuation
            let urlSession = URLSession(configuration: streamSessionConfig, delegate: self, delegateQueue: nil)
            self.streamSession = urlSession
            let dataTask = urlSession.dataTask(with: request)
            self.task = dataTask
            return dataTask
        }
        taskToResume?.resume()
    }

    func cancel() {
        let (taskToCancel, sessionToInvalidate, contToFail) = lock.withLock { () -> (URLSessionDataTask?, URLSession?, CheckedContinuation<(Data, URLResponse), Error>?) in
            isCancelledBeforeStart = true
            let t = self.task
            let s = self.streamSession
            self.task = nil
            self.streamSession = nil
            if !self.isFinished, let cont = self.continuation {
                self.isFinished = true
                self.continuation = nil
                self.accumulatedData.removeAll(keepingCapacity: false)
                return (t, s, cont)
            }
            return (t, s, nil)
        }
        taskToCancel?.cancel()
        sessionToInvalidate?.invalidateAndCancel()
        contToFail?.resume(throwing: CancellationError())
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        lock.withLock {
            didBlockRedirect = true
        }
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        var shouldCancelForSize = false
        var shouldCancelForRedirect = false
        if let http = response as? HTTPURLResponse {
            if (300...399).contains(http.statusCode) {
                shouldCancelForRedirect = true
            } else if (200...299).contains(http.statusCode),
                      http.expectedContentLength > Int64(maxBytes) {
                shouldCancelForSize = true
            }
        }

        lock.withLock {
            self.response = response
            if shouldCancelForRedirect {
                didBlockRedirect = true
            }
            if shouldCancelForSize {
                didExceedMaxBytes = true
            }
            if !shouldCancelForSize && !shouldCancelForRedirect,
               let http = response as? HTTPURLResponse,
               http.expectedContentLength > 0,
               http.expectedContentLength <= Int64(maxBytes) {
                accumulatedData.reserveCapacity(Int(http.expectedContentLength))
            }
        }

        completionHandler((shouldCancelForSize || shouldCancelForRedirect) ? .cancel : .allow)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive data: Data
    ) {
        let exceeded = lock.withLock { () -> Bool in
            if didExceedMaxBytes || didBlockRedirect || isFinished {
                return true
            }
            if accumulatedData.count + data.count > maxBytes {
                didExceedMaxBytes = true
                accumulatedData.removeAll(keepingCapacity: false)
                return true
            }
            accumulatedData.append(data)
            return false
        }
        if exceeded {
            dataTask.cancel()
        }
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        let outcome: (
            cont: CheckedContinuation<(Data, URLResponse), Error>?,
            sessionToClose: URLSession?,
            result: Result<(Data, URLResponse), Error>
        ) = lock.withLock {
            guard let cont = self.continuation, !self.isFinished else {
                return (nil, self.streamSession, .failure(CancellationError()))
            }
            self.isFinished = true
            self.continuation = nil
            let s = self.streamSession
            self.streamSession = nil
            self.task = nil

            let exceeds = self.didExceedMaxBytes
            let blockedRedirect = self.didBlockRedirect
            let dataCopy = self.accumulatedData
            let respCopy = self.response
            self.accumulatedData.removeAll(keepingCapacity: false)

            if exceeds {
                let err = APTRemoteError.serverError(
                    statusCode: 413,
                    code: "stream_too_large",
                    message: "文件体积超过在线预览上限（\(maxBytes / (1024 * 1024)) MB），请尝试视频流式播放或桌面端查看。",
                    envelope: nil
                )
                return (cont, s, .failure(err))
            }
            if blockedRedirect {
                let err = APTRemoteError.forbidden(code: "redirect_forbidden", message: "服务端重定向已被安全策略拦截")
                return (cont, s, .failure(err))
            }
            if let error {
                return (cont, s, .failure(error))
            }
            guard let respCopy else {
                return (cont, s, .failure(APTRemoteError.transport("服务端未返回有效 HTTP 响应")))
            }
            return (cont, s, .success((dataCopy, respCopy)))
        }

        sessionToClose(outcome.sessionToClose)
        outcome.cont?.resume(with: outcome.result)
    }

    private func sessionToClose(_ s: URLSession?) {
        s?.finishTasksAndInvalidate()
    }
}

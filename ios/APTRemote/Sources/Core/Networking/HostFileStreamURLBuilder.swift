import AVFoundation
import Foundation
import UniformTypeIdentifiers

public enum HostFileStreamURLBuilder {
    public static let customStreamHTTPSScheme = "aptstream-https"
    public static let customStreamHTTPScheme = "aptstream-http"

    public static func buildStreamURL(
        host: HostProfile,
        scopeKey: String,
        uri: String
    ) throws -> URL {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false)!
        comps.path = "/_r/api/v1/files/stream"
        comps.queryItems = [
            URLQueryItem(name: "scopeKey", value: scopeKey),
            URLQueryItem(name: "uri", value: uri),
        ]
        guard let finalURL = comps.url else {
            throw APTRemoteError.invalidOrigin("无法构造文件串流 URL")
        }
        assertNoTokenLeak(in: finalURL, token: nil)
        return finalURL
    }

    public static func buildListURL(
        host: HostProfile,
        scopeKey: String,
        uri: String? = nil
    ) throws -> URL {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false)!
        comps.path = "/_r/api/v1/files/list"
        var items = [URLQueryItem(name: "scopeKey", value: scopeKey)]
        if let uri, !uri.isEmpty {
            items.append(URLQueryItem(name: "uri", value: uri))
        }
        comps.queryItems = items
        guard let finalURL = comps.url else {
            throw APTRemoteError.invalidOrigin("无法构造文件列表 URL")
        }
        assertNoTokenLeak(in: finalURL, token: nil)
        return finalURL
    }

    public static func buildAuthHeaders(token: String) -> [String: String] {
        [
            "Authorization": "Bearer \(token)",
            "X-APT-Remote-Client": "ios",
        ]
    }

    public static func customResourceLoaderURL(from streamURL: URL) throws -> URL {
        guard var comps = URLComponents(url: streamURL, resolvingAgainstBaseURL: false),
              let scheme = comps.scheme?.lowercased() else {
            throw APTRemoteError.invalidOrigin("无效的流媒体源 URL")
        }
        switch scheme {
        case "https":
            comps.scheme = customStreamHTTPSScheme
        case "http":
            comps.scheme = customStreamHTTPScheme
        default:
            throw APTRemoteError.invalidOrigin("不支持的媒体流协议 \(scheme)")
        }
        guard let customURL = comps.url else {
            throw APTRemoteError.invalidOrigin("无法构造媒体代理 URL")
        }
        assertNoTokenLeak(in: customURL, token: nil)
        return customURL
    }

    public static func resolveOriginalURL(from customURL: URL) -> URL? {
        guard var comps = URLComponents(url: customURL, resolvingAgainstBaseURL: false),
              let scheme = comps.scheme?.lowercased() else {
            return nil
        }
        switch scheme {
        case customStreamHTTPSScheme:
            comps.scheme = "https"
        case customStreamHTTPScheme:
            comps.scheme = "http"
        default:
            return nil
        }
        return comps.url
    }

    public static func makeAuthenticatedAVURLAsset(
        host: HostProfile,
        scopeKey: String,
        uri: String,
        mimeTypeHint: String? = nil,
        tokenVault: TokenVaultProtocol,
        onError: (@Sendable (APTRemoteError) -> Void)? = nil
    ) throws -> (asset: AVURLAsset, loader: AuthenticatedAVAssetResourceLoader) {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        guard let token = try tokenVault.loadToken(for: host.id), !token.isEmpty else {
            throw APTRemoteError.missingToken(host.id)
        }
        let streamURL = try buildStreamURL(host: host, scopeKey: scopeKey, uri: uri)
        assertNoTokenLeak(in: streamURL, token: token)
        let customURL = try customResourceLoaderURL(from: streamURL)
        assertNoTokenLeak(in: customURL, token: token)

        let loader = AuthenticatedAVAssetResourceLoader(
            expectedOrigin: originURL,
            token: token,
            mimeTypeHint: mimeTypeHint,
            fileExtensionHint: HostFileCategory.fileExtension(from: uri),
            onError: onError
        )
        let asset = AVURLAsset(url: customURL)
        asset.resourceLoader.setDelegate(loader, queue: loader.callbackQueue)
        return (asset, loader)
    }

    public static func assertNoTokenLeak(in url: URL, token: String?) {
        if let token, !token.isEmpty {
            assert(!url.absoluteString.contains(token), "Stream URL must never contain device token")
        }
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        for item in comps?.queryItems ?? [] {
            let lowerName = item.name.lowercased()
            assert(
                lowerName != "token" && lowerName != "auth" && lowerName != "authorization" && lowerName != "pairtoken",
                "Stream URL query must never carry credential parameters"
            )
            if let val = item.value, let token, !token.isEmpty {
                assert(!val.contains(token), "Stream URL query value must never contain device token")
            }
        }
    }
}

public final class AuthenticatedAVAssetResourceLoader: NSObject, AVAssetResourceLoaderDelegate, URLSessionDataDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    public let callbackQueue = DispatchQueue(label: "dev.apt.remote.avloader", qos: .userInitiated)

    private let expectedOrigin: URL
    private let token: String
    private let mimeTypeHint: String?
    private let fileExtensionHint: String
    private let onError: (@Sendable (APTRemoteError) -> Void)?
    private let delegateQueue: OperationQueue
    private let customSession: URLSession?
    private var ownedSession: URLSession?

    private struct LoadingContext {
        let loadingRequest: AVAssetResourceLoadingRequest
        var task: URLSessionDataTask
        var serverOffset: Int64 = 0
        var deliveredOffset: Int64 = 0
        var didBlockRedirect = false
        var failedError: APTRemoteError?
        var shouldCompleteAfterHeader = false
    }

    // 所有读写仅允许在 callbackQueue（或 deinit/invalidate 原子标记）访问
    private let lock = NSLock()
    private var contextsByTaskId: [Int: LoadingContext] = [:]
    private var taskIdByRequestKey: [ObjectIdentifier: Int] = [:]
    private var isInvalidated = false

    public init(
        expectedOrigin: URL,
        token: String,
        mimeTypeHint: String? = nil,
        fileExtensionHint: String = "",
        session: URLSession? = nil,
        onError: (@Sendable (APTRemoteError) -> Void)? = nil
    ) {
        self.expectedOrigin = expectedOrigin
        self.token = token
        self.mimeTypeHint = mimeTypeHint
        self.fileExtensionHint = fileExtensionHint
        self.onError = onError
        self.customSession = session

        let opQueue = OperationQueue()
        opQueue.name = "dev.apt.remote.avloader.net"
        opQueue.maxConcurrentOperationCount = 1
        opQueue.underlyingQueue = callbackQueue
        self.delegateQueue = opQueue
        super.init()

        if session == nil {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            config.urlCache = nil
            config.timeoutIntervalForRequest = 30
            config.timeoutIntervalForResource = 600
            self.ownedSession = URLSession(configuration: config, delegate: self, delegateQueue: opQueue)
        }
    }

    deinit {
        let tasksToCancel = lock.withLock { () -> [URLSessionDataTask] in
            isInvalidated = true
            let list = contextsByTaskId.values.map(\.task)
            contextsByTaskId.removeAll()
            taskIdByRequestKey.removeAll()
            return list
        }
        for t in tasksToCancel {
            t.cancel()
        }
        ownedSession?.invalidateAndCancel()
    }

    private var activeSession: URLSession {
        customSession ?? ownedSession ?? URLSession.shared
    }

    public func invalidate() {
        let (contextsToClose, sessionToClose) = lock.withLock { () -> ([LoadingContext], URLSession?) in
            isInvalidated = true
            let list = Array(contextsByTaskId.values)
            contextsByTaskId.removeAll()
            taskIdByRequestKey.removeAll()
            let s = ownedSession
            ownedSession = nil
            return (list, s)
        }

        for ctx in contextsToClose {
            ctx.task.cancel()
        }
        sessionToClose?.invalidateAndCancel()

        callbackQueue.async { [contextsToClose] in
            for ctx in contextsToClose {
                if !ctx.loadingRequest.isCancelled && !ctx.loadingRequest.isFinished {
                    ctx.loadingRequest.finishLoading(with: CancellationError())
                }
            }
        }
    }

    public func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest
    ) -> Bool {
        guard let customURL = loadingRequest.request.url,
              let originalURL = HostFileStreamURLBuilder.resolveOriginalURL(from: customURL),
              OriginSecurityPolicy.sameOrigin(originalURL, expectedOrigin) else {
            let err = APTRemoteError.forbidden(code: "cross_origin_forbidden", message: "流媒体地址不符合同源安全策略")
            loadingRequest.finishLoading(with: err)
            onError?(err)
            return false
        }

        var urlRequest = URLRequest(url: originalURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        urlRequest.httpMethod = "GET"
        for (hdrKey, hdrVal) in HostFileStreamURLBuilder.buildAuthHeaders(token: token) {
            urlRequest.setValue(hdrVal, forHTTPHeaderField: hdrKey)
        }

        let initialOffset: Int64
        if let dataReq = loadingRequest.dataRequest {
            let offset = max(0, dataReq.requestedOffset)
            initialOffset = offset
            if dataReq.requestsAllDataToEndOfResource {
                urlRequest.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range")
            } else {
                let length = max(1, Int64(dataReq.requestedLength))
                let end = offset + length - 1
                urlRequest.setValue("bytes=\(offset)-\(end)", forHTTPHeaderField: "Range")
            }
        } else {
            initialOffset = 0
            if loadingRequest.contentInformationRequest != nil {
                urlRequest.setValue("bytes=0-1", forHTTPHeaderField: "Range")
            }
        }

        let key = ObjectIdentifier(loadingRequest)
        let startedTask: URLSessionDataTask? = lock.withLock {
            guard !isInvalidated else { return nil }
            let dataTask = activeSession.dataTask(with: urlRequest)
            let ctx = LoadingContext(
                loadingRequest: loadingRequest,
                task: dataTask,
                serverOffset: initialOffset,
                deliveredOffset: initialOffset,
                didBlockRedirect: false,
                failedError: nil,
                shouldCompleteAfterHeader: loadingRequest.dataRequest == nil
            )
            contextsByTaskId[dataTask.taskIdentifier] = ctx
            taskIdByRequestKey[key] = dataTask.taskIdentifier
            return dataTask
        }

        guard let startedTask else {
            if !loadingRequest.isCancelled && !loadingRequest.isFinished {
                loadingRequest.finishLoading(with: CancellationError())
            }
            return false
        }

        startedTask.resume()
        return true
    }

    public func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        didCancel loadingRequest: AVAssetResourceLoadingRequest
    ) {
        let key = ObjectIdentifier(loadingRequest)
        let cancelledTask: URLSessionDataTask? = lock.withLock {
            guard let taskId = taskIdByRequestKey.removeValue(forKey: key) else { return nil }
            return contextsByTaskId.removeValue(forKey: taskId)?.task
        }
        cancelledTask?.cancel()
    }

    // MARK: - URLSessionDataDelegate (serialized onto callbackQueue via delegateQueue)

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        lock.withLock {
            if var ctx = contextsByTaskId[task.taskIdentifier] {
                ctx.didBlockRedirect = true
                contextsByTaskId[task.taskIdentifier] = ctx
            }
        }
        completionHandler(nil)
    }

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        let (invalidated, ctx) = lock.withLock { (isInvalidated, contextsByTaskId[dataTask.taskIdentifier]) }
        guard !invalidated, var current = ctx else {
            completionHandler(.cancel)
            return
        }
        let lr = current.loadingRequest
        if lr.isCancelled || lr.isFinished {
            removeContext(taskId: dataTask.taskIdentifier, loadingRequest: lr)
            completionHandler(.cancel)
            return
        }

        guard let http = response as? HTTPURLResponse else {
            let err = APTRemoteError.transport("非 HTTP 媒体响应")
            removeContext(taskId: dataTask.taskIdentifier, loadingRequest: lr)
            lr.finishLoading(with: err)
            onError?(err)
            completionHandler(.cancel)
            return
        }

        if (300...399).contains(http.statusCode) || current.didBlockRedirect {
            let err = APTRemoteError.forbidden(code: "redirect_forbidden", message: "媒体重定向已被安全策略拦截")
            removeContext(taskId: dataTask.taskIdentifier, loadingRequest: lr)
            lr.finishLoading(with: err)
            onError?(err)
            completionHandler(.cancel)
            return
        }

        guard (200...299).contains(http.statusCode) else {
            let aptErr = mapHTTPStatusError(statusCode: http.statusCode)
            removeContext(taskId: dataTask.taskIdentifier, loadingRequest: lr)
            lr.finishLoading(with: aptErr)
            onError?(aptErr)
            completionHandler(.cancel)
            return
        }

        if let infoReq = lr.contentInformationRequest {
            populateContentInfo(infoReq, from: http)
        }

        if current.shouldCompleteAfterHeader {
            removeContext(taskId: dataTask.taskIdentifier, loadingRequest: lr)
            if !lr.isCancelled && !lr.isFinished {
                lr.finishLoading()
            }
            completionHandler(.cancel)
            return
        }

        if http.statusCode == 200 {
            // 服务端忽略 Range 回落 200 全量响应：从字节 0 起算，稍后按 requestedOffset 切片
            current.serverOffset = 0
        } else if let contentRange = http.value(forHTTPHeaderField: "Content-Range"),
                  let start = Self.parseRangeStart(fromContentRange: contentRange) {
            current.serverOffset = start
        }

        lock.withLock {
            if contextsByTaskId[dataTask.taskIdentifier] != nil {
                contextsByTaskId[dataTask.taskIdentifier] = current
            }
        }
        completionHandler(.allow)
    }

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive data: Data
    ) {
        let (invalidated, ctx) = lock.withLock { (isInvalidated, contextsByTaskId[dataTask.taskIdentifier]) }
        guard !invalidated, var current = ctx else {
            dataTask.cancel()
            return
        }
        let lr = current.loadingRequest
        guard !lr.isCancelled, !lr.isFinished, let dataReq = lr.dataRequest else {
            removeContext(taskId: dataTask.taskIdentifier, loadingRequest: lr)
            dataTask.cancel()
            return
        }

        let chunkStart = current.serverOffset
        let chunkEnd = chunkStart + Int64(data.count)
        current.serverOffset = chunkEnd

        let requestedStart = max(0, dataReq.requestedOffset)
        let desiredStart = max(requestedStart, current.deliveredOffset)
        let requestedEnd: Int64
        if dataReq.requestsAllDataToEndOfResource {
            requestedEnd = Int64.max
        } else {
            requestedEnd = requestedStart + max(0, Int64(dataReq.requestedLength))
        }

        if desiredStart < chunkEnd && desiredStart < requestedEnd {
            let sliceStartOffset = max(0, Int(desiredStart - chunkStart))
            let sliceEndLimit = min(chunkEnd, requestedEnd)
            let sliceEndOffset = min(data.count, Int(sliceEndLimit - chunkStart))
            if sliceEndOffset > sliceStartOffset {
                let sub = data.subdata(in: sliceStartOffset..<sliceEndOffset)
                dataReq.respond(with: sub)
                current.deliveredOffset = chunkStart + Int64(sliceEndOffset)
            }
        }

        let fulfilledTarget = !dataReq.requestsAllDataToEndOfResource && current.deliveredOffset >= requestedEnd
        if fulfilledTarget {
            removeContext(taskId: dataTask.taskIdentifier, loadingRequest: lr)
            if !lr.isCancelled && !lr.isFinished {
                lr.finishLoading()
            }
            dataTask.cancel()
        } else {
            lock.withLock {
                if contextsByTaskId[dataTask.taskIdentifier] != nil {
                    contextsByTaskId[dataTask.taskIdentifier] = current
                }
            }
        }
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        let (invalidated, ctx) = lock.withLock { () -> (Bool, LoadingContext?) in
            let inv = isInvalidated
            guard let found = contextsByTaskId.removeValue(forKey: task.taskIdentifier) else {
                return (inv, nil)
            }
            taskIdByRequestKey.removeValue(forKey: ObjectIdentifier(found.loadingRequest))
            return (inv, found)
        }
        guard let ctx else { return }

        let lr = ctx.loadingRequest
        guard !invalidated, !lr.isCancelled, !lr.isFinished else { return }

        if ctx.didBlockRedirect {
            let err = APTRemoteError.forbidden(code: "redirect_forbidden", message: "媒体重定向已被安全策略拦截")
            lr.finishLoading(with: err)
            onError?(err)
            return
        }

        if let error {
            let urlErr = error as? URLError
            if urlErr?.code == .cancelled || (error is CancellationError) {
                return
            }
            let wrapped = (error as? APTRemoteError) ?? APTRemoteError.transport(error.localizedDescription)
            lr.finishLoading(with: wrapped)
            onError?(wrapped)
        } else {
            lr.finishLoading()
        }
    }

    private func removeContext(taskId: Int, loadingRequest: AVAssetResourceLoadingRequest) {
        lock.withLock {
            contextsByTaskId.removeValue(forKey: taskId)
            taskIdByRequestKey.removeValue(forKey: ObjectIdentifier(loadingRequest))
        }
    }

    private func populateContentInfo(
        _ infoReq: AVAssetResourceLoadingContentInformationRequest,
        from http: HTTPURLResponse
    ) {
        let acceptRanges = (http.value(forHTTPHeaderField: "Accept-Ranges") ?? "").lowercased()
        infoReq.isByteRangeAccessSupported = (http.statusCode == 206) || acceptRanges.contains("bytes")

        if let contentRange = http.value(forHTTPHeaderField: "Content-Range"),
           let totalLength = Self.parseTotalLength(fromContentRange: contentRange) {
            infoReq.contentLength = totalLength
        } else if http.expectedContentLength > 0 {
            infoReq.contentLength = http.expectedContentLength
        }

        let headerMime = http.value(forHTTPHeaderField: "Content-Type")?
            .split(separator: ";")
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let candidateMime = (headerMime?.isEmpty == false && headerMime != "application/octet-stream")
            ? headerMime
            : mimeTypeHint
        if let candidateMime, let utType = UTType(mimeType: candidateMime) {
            infoReq.contentType = utType.identifier
        } else if !fileExtensionHint.isEmpty, let utType = UTType(filenameExtension: fileExtensionHint) {
            infoReq.contentType = utType.identifier
        } else {
            infoReq.contentType = AVFileType.mp4.rawValue
        }
    }

    public static func parseTotalLength(fromContentRange header: String) -> Int64? {
        guard let slashIdx = header.lastIndex(of: "/") else { return nil }
        let suffix = String(header[header.index(after: slashIdx)...]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard suffix != "*" else { return nil }
        guard let len = Int64(suffix), len >= 0 else { return nil }
        return len
    }

    public static func parseRangeStart(fromContentRange header: String) -> Int64? {
        let trimmed = header.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let bytesRange = trimmed.range(of: "bytes ", options: .caseInsensitive) else { return nil }
        let afterBytes = trimmed[bytesRange.upperBound...]
        guard let dashIdx = afterBytes.firstIndex(of: "-") else { return nil }
        let startStr = String(afterBytes[..<dashIdx]).trimmingCharacters(in: .whitespaces)
        guard let start = Int64(startStr), start >= 0 else { return nil }
        return start
    }

    private func mapHTTPStatusError(statusCode: Int) -> APTRemoteError {
        switch statusCode {
        case 401:
            return .unauthorized(code: "unauthorized", message: "授权已失效或过期，请重新扫码配对。")
        case 403:
            return .forbidden(code: "forbidden", message: "宿主机拒绝流式访问该媒体资源。")
        case 404:
            return .serverError(statusCode: 404, code: "not_found", message: "未找到媒体资源或桌面端插件版本较低", envelope: nil)
        default:
            return .serverError(statusCode: statusCode, code: "http_\(statusCode)", message: HTTPURLResponse.localizedString(forStatusCode: statusCode), envelope: nil)
        }
    }
}

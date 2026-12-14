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

public final class AuthenticatedAVAssetResourceLoader: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    public let callbackQueue = DispatchQueue(label: "dev.apt.remote.avloader", qos: .userInitiated)

    private let expectedOrigin: URL
    private let token: String
    private let mimeTypeHint: String?
    private let fileExtensionHint: String
    private let onError: (@Sendable (APTRemoteError) -> Void)?
    private let session: URLSession
    private let noRedirectDelegate: NoRedirectSessionDelegate

    private let lock = NSLock()
    private var activeTasks: [ObjectIdentifier: Task<Void, Never>] = [:]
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

        let redirectGuard = NoRedirectSessionDelegate()
        self.noRedirectDelegate = redirectGuard
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            config.urlCache = nil
            config.timeoutIntervalForRequest = 30
            config.timeoutIntervalForResource = 600
            self.session = URLSession(configuration: config, delegate: redirectGuard, delegateQueue: nil)
        }
        super.init()
    }

    public func invalidate() {
        let tasksToCancel: [Task<Void, Never>] = lock.withLock {
            isInvalidated = true
            let values = Array(activeTasks.values)
            activeTasks.removeAll()
            return values
        }
        for t in tasksToCancel {
            t.cancel()
        }
        session.invalidateAndCancel()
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

        let stillActive = lock.withLock { !isInvalidated }
        guard stillActive else {
            loadingRequest.finishLoading(with: CancellationError())
            return false
        }

        let key = ObjectIdentifier(loadingRequest)
        let box = SendableLoadingRequestBox(request: loadingRequest)
        let task = Task { [weak self] in
            guard let self else { return }
            await self.handleLoadingRequest(box: box, originalURL: originalURL, key: key)
        }
        lock.withLock {
            activeTasks[key] = task
        }
        return true
    }

    public func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        didCancel loadingRequest: AVAssetResourceLoadingRequest
    ) {
        let key = ObjectIdentifier(loadingRequest)
        let task = lock.withLock {
            activeTasks.removeValue(forKey: key)
        }
        task?.cancel()
    }

    private func handleLoadingRequest(
        box: SendableLoadingRequestBox,
        originalURL: URL,
        key: ObjectIdentifier
    ) async {
        defer {
            _ = lock.withLock { activeTasks.removeValue(forKey: key) }
        }

        let loadingRequest = box.request
        if Task.isCancelled || loadingRequest.isCancelled {
            return
        }

        var urlRequest = URLRequest(url: originalURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        urlRequest.httpMethod = "GET"
        for (hdrKey, hdrVal) in HostFileStreamURLBuilder.buildAuthHeaders(token: token) {
            urlRequest.setValue(hdrVal, forHTTPHeaderField: hdrKey)
        }

        let dataReq = loadingRequest.dataRequest
        if let dataReq {
            let offset = max(0, dataReq.requestedOffset)
            if dataReq.requestsAllDataToEndOfResource {
                urlRequest.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range")
            } else {
                let length = max(1, Int64(dataReq.requestedLength))
                let end = offset + length - 1
                urlRequest.setValue("bytes=\(offset)-\(end)", forHTTPHeaderField: "Range")
            }
        } else if loadingRequest.contentInformationRequest != nil {
            urlRequest.setValue("bytes=0-1", forHTTPHeaderField: "Range")
        }

        do {
            let (byteStream, response) = try await session.bytes(for: urlRequest)
            guard let http = response as? HTTPURLResponse else {
                let err = APTRemoteError.transport("非 HTTP 媒体响应")
                loadingRequest.finishLoading(with: err)
                onError?(err)
                return
            }
            if (300...399).contains(http.statusCode) {
                let err = APTRemoteError.forbidden(code: "redirect_forbidden", message: "媒体重定向已被安全策略拦截")
                loadingRequest.finishLoading(with: err)
                onError?(err)
                return
            }
            guard (200...299).contains(http.statusCode) else {
                let aptErr = mapHTTPStatusError(statusCode: http.statusCode)
                loadingRequest.finishLoading(with: aptErr)
                onError?(aptErr)
                return
            }

            if let infoReq = loadingRequest.contentInformationRequest {
                populateContentInfo(infoReq, from: http)
            }

            if let dataReq {
                var chunk = Data()
                chunk.reserveCapacity(65_536)
                for try await byte in byteStream {
                    if Task.isCancelled || loadingRequest.isCancelled {
                        return
                    }
                    chunk.append(byte)
                    if chunk.count >= 65_536 {
                        dataReq.respond(with: chunk)
                        chunk.removeAll(keepingCapacity: true)
                    }
                }
                if !chunk.isEmpty && !Task.isCancelled && !loadingRequest.isCancelled {
                    dataReq.respond(with: chunk)
                }
            }

            if !Task.isCancelled && !loadingRequest.isCancelled {
                loadingRequest.finishLoading()
            }
        } catch is CancellationError {
            if !loadingRequest.isFinished && !loadingRequest.isCancelled {
                loadingRequest.finishLoading(with: CancellationError())
            }
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            if !loadingRequest.isFinished && !loadingRequest.isCancelled {
                loadingRequest.finishLoading(with: urlErr)
            }
        } catch let aptErr as APTRemoteError {
            loadingRequest.finishLoading(with: aptErr)
            onError?(aptErr)
        } catch {
            let wrapped = APTRemoteError.transport(error.localizedDescription)
            loadingRequest.finishLoading(with: wrapped)
            onError?(wrapped)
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
        return Int64(suffix)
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

private final class SendableLoadingRequestBox: @unchecked Sendable {
    let request: AVAssetResourceLoadingRequest
    init(request: AVAssetResourceLoadingRequest) {
        self.request = request
    }
}

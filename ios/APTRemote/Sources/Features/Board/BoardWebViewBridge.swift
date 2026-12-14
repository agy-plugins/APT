import Foundation
import UIKit
import WebKit

public enum BoardNavigationDecision: Equatable, Sendable {
    case allow
    case openInSafari(URL)
    case cancel
}

public enum BoardSecurityPolicy {
    public static func effectivePort(scheme: String, explicitPort: Int?) -> Int {
        if let explicitPort, explicitPort > 0 {
            return explicitPort
        }
        return scheme.lowercased() == "https" ? 443 : 80
    }

    public static func validateMessageOrigin(
        isMainFrame: Bool,
        protocol scheme: String,
        host: String,
        port: Int,
        expectedOrigin: URL
    ) -> Bool {
        guard isMainFrame else { return false }
        guard let expComps = URLComponents(url: expectedOrigin, resolvingAgainstBaseURL: false),
              let expScheme = expComps.scheme?.lowercased(),
              let expHost = expComps.host?.lowercased(),
              !expHost.isEmpty else {
            return false
        }
        let cleanScheme = scheme.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanHost = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard cleanScheme == expScheme, cleanHost == expHost else {
            return false
        }
        let msgEffectivePort = effectivePort(scheme: cleanScheme, explicitPort: port > 0 ? port : nil)
        let expEffectivePort = effectivePort(scheme: expScheme, explicitPort: expComps.port)
        return msgEffectivePort == expEffectivePort
    }

    public static func decideNavigationPolicy(url: URL?, targetOrigin: URL) -> BoardNavigationDecision {
        guard let url else { return .cancel }
        let scheme = (url.scheme ?? "").lowercased()
        guard scheme == "http" || scheme == "https" else {
            return .cancel
        }

        if OriginSecurityPolicy.sameOrigin(url, targetOrigin) {
            let encodedPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath.lowercased()
                ?? url.path.lowercased()
            let pathSegments = url.path.split(separator: "/").map(String.init)
            if encodedPath.contains("%2e") || encodedPath.contains("..") || pathSegments.contains("..") {
                return .cancel
            }
            let path = url.path
            if path == "/_r/shell" || path == "/_r/shell.html" {
                return .cancel
            }
            return .allow
        }

        return .openInSafari(url)
    }

    /// 构造符合 RFC 6265bis 规范的会话 Cookie：
    /// - 仅传 `.originURL` 不设 `.domain`（严格 host-only `__Host-` 合规）
    /// - 使用 `.sameSitePolicy: HTTPCookieStringPolicy.sameSiteStrict`
    /// - 强制校验 `cookie.isHTTPOnly == true` Fail-Closed
    public static func makeSessionCookie(token: String, originURL: URL) -> HTTPCookie? {
        let spec = OriginSecurityPolicy.cookieSecurityParameters(for: originURL)
        var props: [HTTPCookiePropertyKey: Any] = [
            .name: spec.cookieName,
            .value: token,
            .path: "/",
            .originURL: originURL,
            .sameSitePolicy: HTTPCookieStringPolicy.sameSiteStrict,
            HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        ]
        if spec.isSecure {
            props[.secure] = "TRUE"
        }
        guard let cookie = HTTPCookie(properties: props), cookie.isHTTPOnly else {
            return nil
        }
        return cookie
    }

    public static func normalizeDisplayPath(from rawTarget: String) -> String {
        let trimmed = rawTarget.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if trimmed.hasPrefix("file:///") {
            let dropped = String(trimmed.dropFirst("file:///".count))
            let decoded = dropped.removingPercentEncoding ?? dropped
            if decoded.count >= 2 {
                let second = decoded[decoded.index(after: decoded.startIndex)]
                if second == ":" {
                    return decoded
                }
            }
            return "/\(decoded)"
        }
        return trimmed
    }

    public static func buildBootstrapScriptSource(
        hostId: UUID,
        hostName: String,
        role: RemoteRole,
        initialWorkspace: String,
        initialConversationId: String,
        themePayload: [String: Any]
    ) -> String {
        let config: [String: Any] = [
            "hostId": hostId.uuidString,
            "hostName": hostName,
            "role": role.rawValue,
            "initialWorkspace": initialWorkspace,
            "initialConversationId": initialConversationId,
            "theme": themePayload,
        ]
        let jsonData = (try? JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])) ?? Data("{}".utf8)
        let jsonLiteral = String(data: jsonData, encoding: .utf8) ?? "{}"

        // 注意：此处注入对象严禁包含任何 aptr_ 令牌或敏感凭据
        return """
        (function() {
          if (window.__APT_NATIVE_BRIDGE__) return;
          const cfg = \(jsonLiteral);
          const listeners = new Map();
          const bridge = {
            version: 1,
            platform: 'ios-wkwebview',
            hostId: String(cfg.hostId || ''),
            hostName: String(cfg.hostName || ''),
            role: String(cfg.role || 'readonly'),
            initialWorkspace: String(cfg.initialWorkspace || ''),
            initialConversationId: String(cfg.initialConversationId || ''),
            theme: cfg.theme && typeof cfg.theme === 'object' ? Object.freeze(cfg.theme) : Object.freeze({}),
            invoke(type, payload) {
              return window.webkit.messageHandlers.aptBridge.postMessage({
                v: 1,
                type: String(type || ''),
                payload: payload && typeof payload === 'object' ? payload : {}
              });
            },
            on(eventName, fn) {
              if (typeof fn !== 'function') return () => {};
              let set = listeners.get(eventName);
              if (!set) {
                set = new Set();
                listeners.set(eventName, set);
              }
              set.add(fn);
              return () => set.delete(fn);
            },
            _dispatchFromNative(eventName, detail) {
              const set = listeners.get(eventName);
              if (!set) return;
              for (const fn of [...set]) {
                try { fn(detail); } catch (_) {}
              }
            }
          };
          Object.defineProperty(window, '__APT_NATIVE_BRIDGE__', {
            value: Object.freeze(bridge),
            writable: false,
            configurable: false,
            enumerable: false
          });
        })();
        """
    }
}

public struct BridgeMessageEnvelope: Sendable {
    public let type: String
    public let fetchURL: String
    public let fetchMethod: String
    public let fetchHeaders: [String: String]
    public let fetchBody: String?
    public let conversationId: String
    public let threadId: String?
    public let uri: String
    public let text: String
    public let hapticStyle: String
}

@MainActor
public final class BoardWebViewBridge: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate, WKUIDelegate {
    private static let maxCopyTextBytes = 65_536

    public let host: HostProfile
    public let expectedOrigin: URL
    private let client: APTRemoteClientProtocol
    private let diagnosticsStore: ClientDiagnosticsStore
    private let projectsProvider: @MainActor () -> [ProjectSummaryDTO]
    private let onUnauthorized: @MainActor (UUID) -> Void
    private let onToggleConversation: @MainActor (String, String?) -> Void
    private let onAuxFileCopied: @MainActor (String) -> Void
    private let onOpenAuxFileStream: (@MainActor (String) -> Void)?
    private let onOpenExternalURL: @MainActor (URL) -> Void
    private let onBoardReady: @MainActor () -> Void
    private let onNavigationFinished: @MainActor () -> Void
    private let onNavigationFailure: @MainActor (String) -> Void
    private let pasteboardWriter: @MainActor (String) -> Void
    private let hapticEmitter: @MainActor (String) -> Void

    public init(
        host: HostProfile,
        expectedOrigin: URL,
        client: APTRemoteClientProtocol,
        diagnosticsStore: ClientDiagnosticsStore = .shared,
        projectsProvider: @escaping @MainActor () -> [ProjectSummaryDTO],
        onUnauthorized: @escaping @MainActor (UUID) -> Void,
        onToggleConversation: @escaping @MainActor (String, String?) -> Void,
        onAuxFileCopied: @escaping @MainActor (String) -> Void,
        onOpenAuxFileStream: (@MainActor (String) -> Void)? = nil,
        onOpenExternalURL: @escaping @MainActor (URL) -> Void,
        onBoardReady: @escaping @MainActor () -> Void,
        onNavigationFinished: @escaping @MainActor () -> Void = {},
        onNavigationFailure: @escaping @MainActor (String) -> Void = { _ in },
        pasteboardWriter: @escaping @MainActor (String) -> Void = { UIPasteboard.general.string = $0 },
        hapticEmitter: @escaping @MainActor (String) -> Void = { style in
            BoardWebViewBridge.triggerSystemHaptic(style: style)
        }
    ) {
        self.host = host
        self.expectedOrigin = expectedOrigin
        self.client = client
        self.diagnosticsStore = diagnosticsStore
        self.projectsProvider = projectsProvider
        self.onUnauthorized = onUnauthorized
        self.onToggleConversation = onToggleConversation
        self.onAuxFileCopied = onAuxFileCopied
        self.onOpenAuxFileStream = onOpenAuxFileStream
        self.onOpenExternalURL = onOpenExternalURL
        self.onBoardReady = onBoardReady
        self.onNavigationFinished = onNavigationFinished
        self.onNavigationFailure = onNavigationFailure
        self.pasteboardWriter = pasteboardWriter
        self.hapticEmitter = hapticEmitter
        super.init()
    }

    // MARK: - WKScriptMessageHandlerWithReply

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        let isMainFrame = message.frameInfo.isMainFrame
        let secOrigin = message.frameInfo.securityOrigin
        let frameScheme = secOrigin.protocol
        let frameHost = secOrigin.host
        let framePort = secOrigin.port
        let rawBody = message.body as? [String: Any] ?? [:]

        return await handleRawMessage(
            body: rawBody,
            isMainFrame: isMainFrame,
            frameScheme: frameScheme,
            frameHost: frameHost,
            framePort: framePort
        )
    }

    public func handleRawMessage(
        body: [String: Any],
        isMainFrame: Bool,
        frameScheme: String,
        frameHost: String,
        framePort: Int
    ) async -> (Any?, String?) {
        guard BoardSecurityPolicy.validateMessageOrigin(
            isMainFrame: isMainFrame,
            protocol: frameScheme,
            host: frameHost,
            port: framePort,
            expectedOrigin: expectedOrigin
        ) else {
            diagnosticsStore.record(
                level: .warn,
                category: .webview,
                event: "bridge_origin_rejected",
                errorCode: "forbidden_bridge_origin_or_subframe",
                hostOrigin: expectedOrigin.absoluteString,
                meta: ["isMainFrame": .bool(isMainFrame)]
            )
            return (nil, "forbidden_bridge_origin_or_subframe")
        }

        let envelope = extractEnvelope(from: body)
        return await dispatchEnvelope(envelope)
    }

    private func extractEnvelope(from body: [String: Any]) -> BridgeMessageEnvelope {
        let msgType = (body["type"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = body["payload"] as? [String: Any] ?? body
        var hdrs: [String: String] = [:]
        if let rawHdrs = payload["headers"] as? [String: Any] {
            for (k, v) in rawHdrs {
                hdrs[k] = String(describing: v)
            }
        }
        return BridgeMessageEnvelope(
            type: msgType,
            fetchURL: payload["url"] as? String ?? "",
            fetchMethod: payload["method"] as? String ?? "GET",
            fetchHeaders: hdrs,
            fetchBody: payload["body"] as? String,
            conversationId: payload["conversationId"] as? String ?? "",
            threadId: payload["threadId"] as? String,
            uri: payload["uri"] as? String ?? (payload["path"] as? String ?? ""),
            text: payload["text"] as? String ?? "",
            hapticStyle: payload["style"] as? String ?? "light"
        )
    }

    private func dispatchEnvelope(_ env: BridgeMessageEnvelope) async -> (Any?, String?) {
        switch env.type {
        case "fetch":
            return await handleFetch(env)
        case "getConversationMetadata":
            return await handleGetConversationMetadata(conversationId: env.conversationId)
        case "toggleConversation":
            onToggleConversation(env.conversationId, env.threadId)
            return (["ok": true], nil)
        case "openAuxFile", "openFile":
            let displayPath = BoardSecurityPolicy.normalizeDisplayPath(from: env.uri)
            if !displayPath.isEmpty {
                pasteboardWriter(displayPath)
                hapticEmitter("light")
                onAuxFileCopied(displayPath)
                onOpenAuxFileStream?(env.uri)
            }
            return (["ok": !displayPath.isEmpty, "path": displayPath], nil)
        case "copyText":
            guard env.text.utf8.count <= Self.maxCopyTextBytes else {
                return (nil, "copy_text_too_large")
            }
            if !env.text.isEmpty {
                pasteboardWriter(env.text)
            }
            return (["ok": true], nil)
        case "haptic":
            hapticEmitter(env.hapticStyle)
            return (["ok": true], nil)
        case "boardReady":
            diagnosticsStore.record(
                level: .info,
                category: .webview,
                event: "bridge_board_ready",
                hostOrigin: expectedOrigin.absoluteString
            )
            onBoardReady()
            return (["ok": true], nil)
        default:
            diagnosticsStore.record(
                level: .warn,
                category: .webview,
                event: "bridge_unsupported_action",
                errorCode: "unsupported_bridge_action",
                hostOrigin: expectedOrigin.absoluteString
            )
            return (nil, "unsupported_bridge_action")
        }
    }

    private func handleFetch(_ env: BridgeMessageEnvelope) async -> (Any?, String?) {
        let bodyData = env.fetchBody.flatMap { $0.data(using: .utf8) }
        let routeTemplate = DiagnosticScrubber.normalizeRouteTemplate(env.fetchURL)
        let upperMethod = env.fetchMethod.uppercased()
        do {
            let resp = try await client.proxyRawRequest(
                host: host,
                relativePathAndQuery: env.fetchURL,
                method: env.fetchMethod,
                headers: env.fetchHeaders,
                bodyData: bodyData
            )
            if resp.status == 401 {
                onUnauthorized(host.id)
            }
            if resp.status >= 400 {
                diagnosticsStore.record(
                    level: resp.status == 429 || resp.status == 503 ? .warn : .error,
                    category: .webview,
                    event: "bridge_fetch_http_error",
                    routeTemplate: routeTemplate,
                    method: upperMethod,
                    httpStatus: resp.status,
                    errorCode: "http_\(resp.status)",
                    hostOrigin: expectedOrigin.absoluteString
                )
            }
            let reply: [String: Any] = [
                "status": resp.status,
                "statusText": resp.statusText,
                "headers": resp.headers,
                "body": resp.bodyData.base64EncodedString(),
                "isBase64": true,
            ]
            return (reply, nil)
        } catch let err as APTRemoteError {
            if case .unauthorized = err {
                onUnauthorized(host.id)
            }
            diagnosticsStore.record(
                level: .error,
                category: .webview,
                event: "bridge_fetch_failed",
                routeTemplate: routeTemplate,
                method: upperMethod,
                errorCode: err.diagnosticCode,
                hostOrigin: expectedOrigin.absoluteString
            )
            let errBody = try? JSONSerialization.data(withJSONObject: [
                "ok": false,
                "errorCode": "bridge_fetch_error",
                "error": err.localizedDescription,
            ])
            let b64 = (errBody ?? Data("{}".utf8)).base64EncodedString()
            return ([
                "status": 502,
                "statusText": "Bridge Error",
                "headers": ["content-type": "application/json"],
                "body": b64,
                "isBase64": true,
            ], nil)
        } catch {
            if !(error is CancellationError) {
                diagnosticsStore.record(
                    level: .error,
                    category: .webview,
                    event: "bridge_fetch_failed",
                    routeTemplate: routeTemplate,
                    method: upperMethod,
                    errorCode: "bridge_unexpected_error",
                    hostOrigin: expectedOrigin.absoluteString
                )
            }
            return (nil, error.localizedDescription)
        }
    }

    private func handleGetConversationMetadata(conversationId: String) async -> (Any?, String?) {
        let cleanId = conversationId.trimmingCharacters(in: .whitespacesAndNewlines)
        // readonly 角色严禁调用 /_sidecar/get-conversation-metadata，直接走本地缓存项目列表回退
        if host.role == .readonly {
            return (buildReadonlyMetadataFallback(conversationId: cleanId), nil)
        }

        let payloadData = (try? JSONSerialization.data(withJSONObject: ["conversationId": cleanId])) ?? Data("{}".utf8)
        do {
            let resp = try await client.proxyRawRequest(
                host: host,
                relativePathAndQuery: "/_sidecar/get-conversation-metadata",
                method: "POST",
                headers: ["Content-Type": "application/json; charset=utf-8"],
                bodyData: payloadData
            )
            if resp.status == 403 {
                return (buildReadonlyMetadataFallback(conversationId: cleanId), nil)
            }
            if (200...299).contains(resp.status),
               let obj = try? JSONSerialization.jsonObject(with: resp.bodyData) as? [String: Any] {
                return (obj, nil)
            }
            return (buildReadonlyMetadataFallback(conversationId: cleanId), nil)
        } catch {
            return (buildReadonlyMetadataFallback(conversationId: cleanId), nil)
        }
    }

    private func buildReadonlyMetadataFallback(conversationId: String) -> [String: Any] {
        let projects = projectsProvider()
        let matched = projects.first { $0.coordinatorId == conversationId } ?? projects.first
        let uris = matched.map { $0.workspacePath.isEmpty ? [] : [$0.workspacePath] } ?? []
        return [
            "conversationId": conversationId,
            "workspaceUris": uris,
            "title": matched?.projectName ?? "",
            "readonlyFallback": true,
        ]
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    public func handleNavigationResponse(isMainFrame: Bool, statusCode: Int) -> WKNavigationResponsePolicy {
        if isMainFrame && statusCode == 401 {
            diagnosticsStore.record(
                level: .warn,
                category: .webview,
                event: "webview_navigation_401",
                httpStatus: 401,
                errorCode: "unauthorized",
                hostOrigin: expectedOrigin.absoluteString
            )
            onUnauthorized(host.id)
            return .cancel
        }
        return .allow
    }

    public func resolveNavigationActionPolicy(
        url: URL?,
        isMainFrame: Bool,
        navigationType: WKNavigationType
    ) -> WKNavigationActionPolicy {
        let decision = BoardSecurityPolicy.decideNavigationPolicy(url: url, targetOrigin: expectedOrigin)
        if !isMainFrame {
            switch decision {
            case .allow:
                return .allow
            case .openInSafari, .cancel:
                return .cancel
            }
        }

        switch decision {
        case .allow:
            return .allow
        case .openInSafari(let externalURL):
            if navigationType == .linkActivated {
                onOpenExternalURL(externalURL)
            }
            return .cancel
        case .cancel:
            return .cancel
        }
    }

    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        resolveNavigationActionPolicy(
            url: navigationAction.request.url,
            isMainFrame: navigationAction.targetFrame?.isMainFrame ?? true,
            navigationType: navigationAction.navigationType
        )
    }

    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse
    ) async -> WKNavigationResponsePolicy {
        let statusCode = (navigationResponse.response as? HTTPURLResponse)?.statusCode ?? 200
        return handleNavigationResponse(isMainFrame: navigationResponse.isForMainFrame, statusCode: statusCode)
    }

    public func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        switch BoardSecurityPolicy.decideNavigationPolicy(
            url: navigationAction.request.url,
            targetOrigin: expectedOrigin
        ) {
        case .allow:
            webView.load(navigationAction.request)
        case .openInSafari(let externalURL):
            if navigationAction.navigationType == .linkActivated {
                onOpenExternalURL(externalURL)
            }
        case .cancel:
            break
        }
        return nil
    }

    public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        onNavigationFinished()
    }

    public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        diagnosticsStore.record(
            level: .error,
            category: .webview,
            event: "webview_navigation_failed",
            errorCode: "nsurl_\(nsErr.code)",
            hostOrigin: expectedOrigin.absoluteString,
            meta: ["phase": .string("committed")]
        )
        onNavigationFailure(error.localizedDescription)
    }

    public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        diagnosticsStore.record(
            level: .error,
            category: .webview,
            event: "webview_navigation_failed",
            errorCode: "nsurl_\(nsErr.code)",
            hostOrigin: expectedOrigin.absoluteString,
            meta: ["phase": .string("provisional")]
        )
        onNavigationFailure(error.localizedDescription)
    }

    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        diagnosticsStore.record(
            level: .error,
            category: .webview,
            event: "webview_process_terminated",
            errorCode: "web_process_terminated",
            hostOrigin: expectedOrigin.absoluteString
        )
        onNavigationFailure("看板渲染进程意外终止，请点击重试。")
    }

    public static func triggerSystemHaptic(style: String) {
        switch style {
        case "success":
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "warning":
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case "error":
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        case "medium":
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        default:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }
}

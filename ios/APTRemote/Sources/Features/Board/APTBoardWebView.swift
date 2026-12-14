import SwiftUI
import UIKit
import WebKit

public struct APTBoardWebView: UIViewRepresentable {
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let originURL: URL
    public let scopeKey: String
    public let workspacePath: String
    public let coordinatorId: String
    public let isVisible: Bool
    public let reloadNonce: Int
    public let store: MultiHostStore
    public let router: AppRouter
    public let onBoardReady: @MainActor () -> Void
    public let onNavigationFinished: @MainActor () -> Void
    public let onAuxFileCopied: @MainActor (String) -> Void
    public let onOpenAuxFileStream: @MainActor (String) -> Void
    public let onLoadError: @MainActor (String) -> Void

    public init(
        host: HostProfile,
        originURL: URL,
        scopeKey: String,
        workspacePath: String,
        coordinatorId: String,
        isVisible: Bool,
        reloadNonce: Int,
        store: MultiHostStore,
        router: AppRouter,
        onBoardReady: @escaping @MainActor () -> Void,
        onNavigationFinished: @escaping @MainActor () -> Void = {},
        onAuxFileCopied: @escaping @MainActor (String) -> Void,
        onOpenAuxFileStream: @escaping @MainActor (String) -> Void = { _ in },
        onLoadError: @escaping @MainActor (String) -> Void
    ) {
        self.host = host
        self.originURL = originURL
        self.scopeKey = scopeKey
        self.workspacePath = workspacePath
        self.coordinatorId = coordinatorId
        self.isVisible = isVisible
        self.reloadNonce = reloadNonce
        self.store = store
        self.router = router
        self.onBoardReady = onBoardReady
        self.onNavigationFinished = onNavigationFinished
        self.onAuxFileCopied = onAuxFileCopied
        self.onOpenAuxFileStream = onOpenAuxFileStream
        self.onLoadError = onLoadError
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(
            hostId: host.id,
            scopeKey: scopeKey,
            workspacePath: workspacePath,
            coordinatorId: coordinatorId,
            themePreset: theme.preset,
            themeIsDark: theme.isDark,
            isVisible: isVisible,
            reloadNonce: reloadNonce
        )
    }

    public func makeUIView(context: Context) -> WKWebView {
        let dataStore = WKWebsiteDataStore.nonPersistent()
        let contentController = WKUserContentController()

        let scriptSource = BoardSecurityPolicy.buildBootstrapScriptSource(
            hostId: host.id,
            hostName: host.name,
            role: host.role,
            initialWorkspace: workspacePath,
            initialConversationId: coordinatorId,
            themePayload: theme.webBridgePayload
        )
        let userScript = WKUserScript(
            source: scriptSource,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true,
            in: .page
        )
        contentController.addUserScript(userScript)

        let bridge = BoardWebViewBridge(
            host: host,
            expectedOrigin: originURL,
            client: store.client,
            projectsProvider: { [weak store] in
                guard let store else { return [] }
                return store.snapshotsByHostId[host.id]?.projects ?? []
            },
            onUnauthorized: { [weak store] unauthorizedId in
                store?.markHostUnauthorized(unauthorizedId, message: "看板会话鉴权失效（401），已销毁内存 Cookie")
                Self.purgeDataStore(dataStore)
            },
            onToggleConversation: { [weak store, weak router] convId, _ in
                guard let store, let router else { return }
                router.switchFromBoardToCoordinator(store: store, hostId: host.id, conversationId: convId)
            },
            onAuxFileCopied: onAuxFileCopied,
            onOpenAuxFileStream: onOpenAuxFileStream,
            onOpenExternalURL: { [weak router] extURL in
                router?.externalSafariURL = extURL
            },
            onBoardReady: onBoardReady,
            onNavigationFinished: onNavigationFinished,
            onNavigationFailure: onLoadError
        )
        contentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "aptBridge")

        let config = WKWebViewConfiguration()
        config.websiteDataStore = dataStore
        config.userContentController = contentController
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = UIColor.clear
        webView.scrollView.backgroundColor = UIColor.clear
        webView.navigationDelegate = bridge
        webView.uiDelegate = bridge

        context.coordinator.bridge = bridge
        context.coordinator.dataStore = dataStore

        loadInitialPage(in: webView, dataStore: dataStore)
        return webView
    }

    public func updateUIView(_ webView: WKWebView, context: Context) {
        let coord = context.coordinator
        if coord.lastReloadNonce != reloadNonce {
            coord.lastReloadNonce = reloadNonce
            if let ds = coord.dataStore {
                loadInitialPage(in: webView, dataStore: ds)
            }
        }

        if coord.lastScopeKey != scopeKey || coord.lastCoordinatorId != coordinatorId {
            coord.lastScopeKey = scopeKey
            coord.lastWorkspacePath = workspacePath
            coord.lastCoordinatorId = coordinatorId
            dispatchNativeEvent(
                in: webView,
                eventName: "workspaceChange",
                detail: [
                    "uris": workspacePath.isEmpty ? [] : [workspacePath],
                    "scopeKey": scopeKey,
                    "coordinatorId": coordinatorId,
                ]
            )
            if !coordinatorId.isEmpty {
                dispatchNativeEvent(
                    in: webView,
                    eventName: "conversationChange",
                    detail: ["conversationId": coordinatorId]
                )
            }
        }

        if coord.lastThemePreset != theme.preset || coord.lastThemeIsDark != theme.isDark {
            coord.lastThemePreset = theme.preset
            coord.lastThemeIsDark = theme.isDark
            dispatchNativeEvent(in: webView, eventName: "themeChange", detail: theme.webBridgePayload)
        }

        if coord.lastVisible != isVisible {
            coord.lastVisible = isVisible
            dispatchNativeEvent(in: webView, eventName: "visibilityChange", detail: ["visible": isVisible])
        }
    }

    public static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.stopLoading()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "aptBridge", contentWorld: .page)
        webView.configuration.userContentController.removeAllUserScripts()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        if let ds = coordinator.dataStore {
            purgeDataStore(ds)
        }
        coordinator.bridge = nil
        coordinator.dataStore = nil
    }

    private func loadInitialPage(in webView: WKWebView, dataStore: WKWebsiteDataStore) {
        let reportError = onLoadError
        guard let token = try? store.tokenVault.loadToken(for: host.id),
              !token.isEmpty else {
            Task { @MainActor in
                reportError("未找到该宿主机的访问令牌，请重新配对。")
            }
            return
        }

        guard let cookie = BoardSecurityPolicy.makeSessionCookie(token: token, originURL: originURL) else {
            Task { @MainActor in
                reportError("无法构造满足 HttpOnly 安全策略的看板会话 Cookie，已阻止加载。")
            }
            return
        }

        var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false)!
        comps.path = "/"
        var queryItems: [URLQueryItem] = []
        if !coordinatorId.isEmpty {
            queryItems.append(URLQueryItem(name: "conversationId", value: coordinatorId))
        }
        if !workspacePath.isEmpty {
            queryItems.append(URLQueryItem(name: "workspace", value: workspacePath))
        }
        comps.queryItems = queryItems.isEmpty ? nil : queryItems

        guard let targetURL = comps.url else { return }
        let request = URLRequest(url: targetURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)

        Task { @MainActor in
            await dataStore.httpCookieStore.setCookie(cookie)
            webView.load(request)
        }
    }

    private func dispatchNativeEvent(in webView: WKWebView, eventName: String, detail: [String: Any]) {
        guard let jsonData = try? JSONSerialization.data(withJSONObject: detail),
              let jsonStr = String(data: jsonData, encoding: .utf8),
              let nameData = try? JSONSerialization.data(withJSONObject: [eventName]),
              let nameArrStr = String(data: nameData, encoding: .utf8) else {
            return
        }
        let js = "window.__APT_NATIVE_BRIDGE__?._dispatchFromNative((\(nameArrStr))[0], \(jsonStr));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    @MainActor
    private static func purgeDataStore(_ dataStore: WKWebsiteDataStore) {
        let allTypes = WKWebsiteDataStore.allWebsiteDataTypes()
        Task { @MainActor in
            let records = await dataStore.dataRecords(ofTypes: allTypes)
            await dataStore.removeData(ofTypes: allTypes, for: records)
        }
    }

    public final class Coordinator {
        var hostId: UUID
        var lastScopeKey: String
        var lastWorkspacePath: String
        var lastCoordinatorId: String
        var lastThemePreset: APTThemePreset
        var lastThemeIsDark: Bool
        var lastVisible: Bool
        var lastReloadNonce: Int
        var bridge: BoardWebViewBridge?
        var dataStore: WKWebsiteDataStore?

        init(
            hostId: UUID,
            scopeKey: String,
            workspacePath: String,
            coordinatorId: String,
            themePreset: APTThemePreset,
            themeIsDark: Bool,
            isVisible: Bool,
            reloadNonce: Int
        ) {
            self.hostId = hostId
            self.lastScopeKey = scopeKey
            self.lastWorkspacePath = workspacePath
            self.lastCoordinatorId = coordinatorId
            self.lastThemePreset = themePreset
            self.lastThemeIsDark = themeIsDark
            self.lastVisible = isVisible
            self.lastReloadNonce = reloadNonce
        }
    }
}

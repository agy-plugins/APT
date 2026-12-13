import XCTest
@testable import APTRemote

@MainActor
final class WebViewBridgeSecurityTests: XCTestCase {
    func testBridgeRejectsSubframeAndCrossOriginAndHandlesReadonlyMetadataFallback() async throws {
        let originURL = URL(string: "https://home.example.ts.net")!
        let roHost = HostProfile(
            id: UUID(),
            name: "Home-PC",
            origin: "https://home.example.ts.net",
            role: .readonly,
            deviceId: "dev_ro"
        )
        let client = MockAPTRemoteClient()
        let projects = [
            ProjectSummaryDTO(
                scopeKey: "/repo/apt",
                coordinatorId: "coord-ro-1",
                projectName: "APT",
                workspacePath: "/repo/apt"
            ),
        ]

        var toggledCoord: String?
        var copiedAuxPath: String?
        var unauthorizedHit = false

        let bridge = BoardWebViewBridge(
            host: roHost,
            expectedOrigin: originURL,
            client: client,
            projectsProvider: { projects },
            onUnauthorized: { _ in unauthorizedHit = true },
            onToggleConversation: { cid, _ in toggledCoord = cid },
            onAuxFileCopied: { path in copiedAuxPath = path },
            onOpenExternalURL: { _ in },
            onBoardReady: {},
            pasteboardWriter: { _ in },
            hapticEmitter: { _ in }
        )

        // 1. 非主 Frame 必须 Fail-Closed 拦截
        let subframeReply = await bridge.handleRawMessage(
            body: ["type": "fetch", "payload": ["url": "/api/state", "method": "GET"]],
            isMainFrame: false,
            frameScheme: "https",
            frameHost: "home.example.ts.net",
            framePort: 0
        )
        XCTAssertNil(subframeReply.0)
        XCTAssertEqual(subframeReply.1, "forbidden_bridge_origin_or_subframe")

        // 2. 异源或端口不匹配必须 Fail-Closed 拦截
        let evilOriginReply = await bridge.handleRawMessage(
            body: ["type": "fetch", "payload": ["url": "/api/state", "method": "GET"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "evil.example.com",
            framePort: 0
        )
        XCTAssertEqual(evilOriginReply.1, "forbidden_bridge_origin_or_subframe")

        let portMismatchReply = await bridge.handleRawMessage(
            body: ["type": "fetch", "payload": ["url": "/api/state", "method": "GET"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.example.ts.net",
            framePort: 8443
        )
        XCTAssertEqual(portMismatchReply.1, "forbidden_bridge_origin_or_subframe")

        // 3. readonly 角色下 getConversationMetadata 必须走本地缓存回退且零请求 /_sidecar/*
        let metaReply = await bridge.handleRawMessage(
            body: ["type": "getConversationMetadata", "payload": ["conversationId": "coord-ro-1"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.example.ts.net",
            framePort: 0
        )
        XCTAssertNil(metaReply.1)
        let metaDict = try XCTUnwrap(metaReply.0 as? [String: Any])
        XCTAssertEqual(metaDict["readonlyFallback"] as? Bool, true)
        XCTAssertEqual(metaDict["title"] as? String, "APT")
        XCTAssertEqual(metaDict["workspaceUris"] as? [String], ["/repo/apt"])
        XCTAssertFalse(client.recordedProxyPaths.contains("/_sidecar/get-conversation-metadata"))

        // 4. toggleConversation 与 openAuxFile
        _ = await bridge.handleRawMessage(
            body: ["type": "toggleConversation", "payload": ["conversationId": "coord-ro-1"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.example.ts.net",
            framePort: 0
        )
        XCTAssertEqual(toggledCoord, "coord-ro-1")

        _ = await bridge.handleRawMessage(
            body: ["type": "openAuxFile", "payload": ["uri": "file:///C:/repo/README.md"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.example.ts.net",
            framePort: 0
        )
        XCTAssertEqual(copiedAuxPath, "C:/repo/README.md")

        // 5. fetch 401 同步触发 onUnauthorized
        client.proxyHandler = { _, _, _, _, _ in
            RawHTTPBridgeResponse(status: 401, statusText: "Unauthorized", headers: [:], bodyData: Data(#"{"ok":false}"#.utf8))
        }
        let unauthFetch = await bridge.handleRawMessage(
            body: ["type": "fetch", "payload": ["url": "/api/state", "method": "GET"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.example.ts.net",
            framePort: 0
        )
        let fetchDict = try XCTUnwrap(unauthFetch.0 as? [String: Any])
        XCTAssertEqual(fetchDict["status"] as? Int, 401)
        XCTAssertTrue(unauthorizedHit)
    }

    func testNavigationPolicyAndBootstrapScriptContainZeroPlaintextTokens() {
        let origin = URL(string: "https://home.example.ts.net")!

        XCTAssertEqual(
            BoardSecurityPolicy.decideNavigationPolicy(url: URL(string: "https://home.example.ts.net/?conversationId=c1"), targetOrigin: origin),
            .allow
        )
        XCTAssertEqual(
            BoardSecurityPolicy.decideNavigationPolicy(url: URL(string: "https://home.example.ts.net/_r/shell"), targetOrigin: origin),
            .cancel
        )
        XCTAssertEqual(
            BoardSecurityPolicy.decideNavigationPolicy(url: URL(string: "https://home.example.ts.net/%2e%2e/secret"), targetOrigin: origin),
            .cancel
        )
        let ext = URL(string: "https://github.com/agy-plugins/APT/issues/95")!
        XCTAssertEqual(
            BoardSecurityPolicy.decideNavigationPolicy(url: ext, targetOrigin: origin),
            .openInSafari(ext)
        )
        XCTAssertEqual(
            BoardSecurityPolicy.decideNavigationPolicy(url: URL(string: "javascript:alert(1)"), targetOrigin: origin),
            .cancel
        )
        XCTAssertEqual(
            BoardSecurityPolicy.decideNavigationPolicy(url: URL(string: "file:///etc/passwd"), targetOrigin: origin),
            .cancel
        )

        let script = BoardSecurityPolicy.buildBootstrapScriptSource(
            hostId: UUID(),
            hostName: "Home\"; alert('xss');//",
            role: .control,
            initialWorkspace: "/repo/apt",
            initialConversationId: "coord-1",
            themePayload: APTThemePreset.t3Dark.palette.webBridgePayload
        )
        XCTAssertFalse(script.contains("aptr_"))
        XCTAssertTrue(script.contains("window.__APT_NATIVE_BRIDGE__"))
        XCTAssertTrue(script.contains("ios-wkwebview"))
    }

    func testHostOnlyHttpOnlyCookieCopyLimitQueryDotsAnd401NavigationResponse() async throws {
        let origin = URL(string: "https://home.example.ts.net")!

        // 1. __Host- 会话 Cookie 必须 host-only（无前导 dot）、HttpOnly、Secure 且 SameSite=Strict
        let cookie = try XCTUnwrap(
            BoardSecurityPolicy.makeSessionCookie(
                token: "aptr_secret_123456789012345678901234",
                originURL: origin
            )
        )
        XCTAssertEqual(cookie.name, "__Host-apt_remote_sid")
        XCTAssertTrue(cookie.isHTTPOnly)
        XCTAssertTrue(cookie.isSecure)
        XCTAssertEqual(cookie.path, "/")
        XCTAssertEqual(cookie.domain, "home.example.ts.net")
        XCTAssertFalse(cookie.domain.hasPrefix("."))
        XCTAssertEqual(cookie.sameSitePolicy, .sameSiteStrict)

        // 2. query string 中的 .. 不得误伤合法同源导航，仅 path 段拦截 .. / %2e
        XCTAssertEqual(
            BoardSecurityPolicy.decideNavigationPolicy(
                url: URL(string: "https://home.example.ts.net/?q=..%2fnotes")!,
                targetOrigin: origin
            ),
            .allow
        )
        XCTAssertEqual(
            BoardSecurityPolicy.decideNavigationPolicy(
                url: URL(string: "https://home.example.ts.net/foo/%2e%2e/secret")!,
                targetOrigin: origin
            ),
            .cancel
        )

        // 3. copyText 超 64 KB 拒收 + navigationResponse 401 吊销并 cancel
        var unauthorizedIds: [UUID] = []
        var pastedTexts: [String] = []
        let host = HostProfile(id: UUID(), name: "Home", origin: origin.absoluteString, role: .control, deviceId: "dev_ctrl")
        let bridge = BoardWebViewBridge(
            host: host,
            expectedOrigin: origin,
            client: MockAPTRemoteClient(),
            projectsProvider: { [] },
            onUnauthorized: { id in unauthorizedIds.append(id) },
            onToggleConversation: { _, _ in },
            onAuxFileCopied: { _ in },
            onOpenExternalURL: { _ in },
            onBoardReady: {},
            pasteboardWriter: { txt in pastedTexts.append(txt) },
            hapticEmitter: { _ in }
        )

        let oversizedCopy = await bridge.handleRawMessage(
            body: ["type": "copyText", "payload": ["text": String(repeating: "z", count: 65_537)]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.example.ts.net",
            framePort: 0
        )
        XCTAssertNil(oversizedCopy.0)
        XCTAssertEqual(oversizedCopy.1, "copy_text_too_large")
        XCTAssertTrue(pastedTexts.isEmpty)

        let validCopy = await bridge.handleRawMessage(
            body: ["type": "copyText", "payload": ["text": "apt-copy-ok"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.example.ts.net",
            framePort: 0
        )
        XCTAssertNil(validCopy.1)
        XCTAssertEqual(pastedTexts, ["apt-copy-ok"])

        XCTAssertEqual(bridge.handleNavigationResponse(isMainFrame: false, statusCode: 401), .allow)
        XCTAssertEqual(bridge.handleNavigationResponse(isMainFrame: true, statusCode: 200), .allow)
        XCTAssertTrue(unauthorizedIds.isEmpty)

        XCTAssertEqual(bridge.handleNavigationResponse(isMainFrame: true, statusCode: 401), .cancel)
        XCTAssertEqual(unauthorizedIds, [host.id])
    }

    func testSubframeNavigationBlocksShellTraversalAndExternalSafariPopups() {
        let origin = URL(string: "https://home.example.ts.net")!
        var openedExternal: [URL] = []
        let host = HostProfile(id: UUID(), name: "Home", origin: origin.absoluteString, role: .control, deviceId: "dev_ctrl")
        let bridge = BoardWebViewBridge(
            host: host,
            expectedOrigin: origin,
            client: MockAPTRemoteClient(),
            projectsProvider: { [] },
            onUnauthorized: { _ in },
            onToggleConversation: { _, _ in },
            onAuxFileCopied: { _ in },
            onOpenExternalURL: { url in openedExternal.append(url) },
            onBoardReady: {},
            pasteboardWriter: { _ in },
            hapticEmitter: { _ in }
        )

        // 子 frame 仅允许同源安全路径，严禁 /_r/shell、路径穿越及外链弹窗
        XCTAssertEqual(
            bridge.resolveNavigationActionPolicy(url: URL(string: "https://home.example.ts.net/sub"), isMainFrame: false, navigationType: .linkActivated),
            .allow
        )
        XCTAssertEqual(
            bridge.resolveNavigationActionPolicy(url: URL(string: "https://home.example.ts.net/_r/shell"), isMainFrame: false, navigationType: .other),
            .cancel
        )
        XCTAssertEqual(
            bridge.resolveNavigationActionPolicy(url: URL(string: "https://home.example.ts.net/%2e%2e/secret"), isMainFrame: false, navigationType: .other),
            .cancel
        )
        let ext = URL(string: "https://github.com/agy-plugins/APT")!
        XCTAssertEqual(
            bridge.resolveNavigationActionPolicy(url: ext, isMainFrame: false, navigationType: .linkActivated),
            .cancel
        )
        XCTAssertTrue(openedExternal.isEmpty)

        // 主 frame 非 linkActivated 跨域导航直接取消，仅 linkActivated 呼起 Safari
        XCTAssertEqual(
            bridge.resolveNavigationActionPolicy(url: ext, isMainFrame: true, navigationType: .other),
            .cancel
        )
        XCTAssertTrue(openedExternal.isEmpty)

        XCTAssertEqual(
            bridge.resolveNavigationActionPolicy(url: ext, isMainFrame: true, navigationType: .linkActivated),
            .cancel
        )
        XCTAssertEqual(openedExternal, [ext])
    }
}

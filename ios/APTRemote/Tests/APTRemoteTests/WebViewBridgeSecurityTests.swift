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
}

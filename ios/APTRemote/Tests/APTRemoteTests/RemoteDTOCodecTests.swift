import XCTest
@testable import APTRemote

final class RemoteDTOCodecTests: XCTestCase {
    private let decoder = JSONDecoder()

    func testAll18EndpointDTOsDecodeCleanly() throws {
        // 1. /health (anon + auth)
        let healthAnon = try decoder.decode(
            HealthResponse.self,
            from: Data(#"{"ok":true,"apiVersion":"v1","authRequired":true}"#.utf8)
        )
        XCTAssertTrue(healthAnon.authRequired)

        let healthAuth = try decoder.decode(
            HealthResponse.self,
            from: Data(#"{"ok":true,"apiVersion":"v1","authRequired":false,"lsOnline":true,"apiRevision":42,"hostName":"Work-PC","capabilities":["remote_access_gateway"],"role":"control","deviceId":"dev_1"}"#.utf8)
        )
        XCTAssertEqual(healthAuth.lsOnline, true)
        XCTAssertEqual(healthAuth.role, .control)

        // 2. /auth/redeem
        let redeem = try decoder.decode(
            RedeemPairingResponse.self,
            from: Data(#"{"ok":true,"token":"aptr_abc123456789012345678901234","device":{"id":"dev_1","name":"iPhone","platform":"ios","role":"control","createdAt":"2026-12-14T00:00:00Z","expiresAt":"2027-03-14T00:00:00Z","expiresAtMs":1800000000000,"isExpired":false,"lastSeenAt":"","lastIp":"100.64.0.2","revokedAt":null,"isRevoked":false,"userAgent":"APTRemote"},"hostName":"Work-PC","apiRev":42,"role":"control"}"#.utf8)
        )
        XCTAssertEqual(redeem.apiRev, 42)
        XCTAssertEqual(redeem.device.id, "dev_1")

        // 3. /auth/session & 4. /auth/devices & 5. /auth/revoke
        let session = try decoder.decode(
            SessionResponse.self,
            from: Data(#"{"ok":true,"device":{"id":"dev_1","name":"iPhone","role":"readonly"},"role":"readonly","authMode":"bearer","hostName":"Work-PC","apiRev":42}"#.utf8)
        )
        XCTAssertEqual(session.role, .readonly)

        let devices = try decoder.decode(
            DevicesResponse.self,
            from: Data(#"{"ok":true,"devices":[{"id":"dev_1","name":"iPhone","role":"control"}]}"#.utf8)
        )
        XCTAssertEqual(devices.devices.count, 1)

        let revoke = try decoder.decode(
            RevokeDeviceResponse.self,
            from: Data(#"{"ok":true,"revoked":true,"deviceId":"dev_1","alreadyRevoked":false,"selfRevoked":true}"#.utf8)
        )
        XCTAssertEqual(revoke.selfRevoked, true)

        // 6. /summary & 7. /projects
        let summary = try decoder.decode(
            HostSummaryResponse.self,
            from: Data(#"{"ok":true,"hostName":"Home-PC","lsOnline":true,"apiRevision":42,"projectCount":1,"activeThreadCount":2,"runningThreadCount":1,"pendingDecisionCount":1,"openTodoCount":4,"projects":[{"scopeKey":"k1","coordinatorId":"c1","projectId":"p1","projectName":"APT","workspacePath":"/repo","defaultBranch":"dev","updatedAt":"2026-12-14T00:00:00Z","activeThreadCount":2,"runningThreadCount":1,"waitingThreadCount":0,"pendingDecisionCount":1,"activeTaskCount":1,"openTodoCount":4,"coordinatorLive":{"runState":"RUN_STATE_RUNNING","isRunning":true,"waitingForUserLocked":false,"currentStepTitle":"实现 Phase 2"}}]}"#.utf8)
        )
        XCTAssertEqual(summary.projects.first?.coordinatorLive?.isRunning, true)

        let projects = try decoder.decode(
            ProjectsResponse.self,
            from: Data(#"{"ok":true,"hostName":"Home-PC","lsOnline":true,"apiRevision":42,"probedCoordinatorIds":["c1"],"projects":[]}"#.utf8)
        )
        XCTAssertEqual(projects.probedCoordinatorIds, ["c1"])

        // 8. /decisions & 9. /decisions/resolve
        let decisions = try decoder.decode(
            DecisionsResponse.self,
            from: Data(#"{"ok":true,"hostName":"Home-PC","lsOnline":true,"total":1,"decisions":[{"id":"auto:worktree_merge_ready:thr-1","source":"auto","autoKind":"worktree_merge_ready","lastCommit":"abc123","threadId":"thr-1","threadLocalId":"thr-971","title":"分支已就绪，待合入","summary":"Phase 2 (+2 commits)","workspaceKey":"k1","coordinatorId":"c1","projectName":"APT","lsOnline":true,"canMutate":true,"canDismiss":true,"canSendToCoordinator":true,"options":[{"id":"merge_to_target","label":"合入目标分支","action":"send_coordinator","style":"primary","requiresLsOnline":true,"executable":true},{"id":"dismiss","label":"忽略","action":"dismiss","requiresLsOnline":false,"executable":true}]}]}"#.utf8)
        )
        XCTAssertEqual(decisions.decisions.first?.scopeKey, "k1")
        XCTAssertEqual(decisions.decisions.first?.options.last?.requiresLsOnline, false)

        let decResolve = try decoder.decode(
            DecisionResolveResponse.self,
            from: Data(#"{"ok":true,"scopeKey":"k1","coordinatorId":"c1","action":"dismiss"}"#.utf8)
        )
        XCTAssertTrue(decResolve.ok)

        // 10. /tasks & 11. /dispatch & 12. /todos/advance
        let tasks = try decoder.decode(
            TasksListResponse.self,
            from: Data(##"{"ok":true,"total":1,"tasks":[{"taskKey":"tsk-k1","localId":"tsk-083","scopeKey":"k1","coordinatorId":"c1","projectName":"APT","title":"远程模块","status":"active","issueRef":"#95","labels":["v3.x"],"summary":"实现 Phase 2","briefPath":".agents/tasks/tsk-083.md","roadmapSummary":{"done":3,"total":5,"nextTodo":"编写单测"},"docs":[{"id":"doc-1","kind":"spec","title":"架构蓝图","target":".agents/tasks/tsk-083-remote-architecture.md"}],"threadIds":["thr-1"],"threads":[{"threadId":"thr-1","localId":"thr-971","title":"SwiftUI","engine":"antigravity","runState":"RUN_STATE_RUNNING","branch":"thread/thr-971","updatedAt":"2026-12-14T00:00:00Z"}],"updatedAt":"2026-12-14T00:00:00Z"}]}"##.utf8)
        )
        XCTAssertEqual(tasks.tasks.first?.roadmapSummary?.done, 3)

        let dispatch = try decoder.decode(
            DispatchThreadResponse.self,
            from: Data(#"{"ok":true,"engine":"codex","scopeKey":"k1","coordinatorId":"c1","thread":{"threadId":"thr-2","localId":"thr-972","title":"Check"}}"#.utf8)
        )
        XCTAssertEqual(dispatch.engine, "codex")

        let todoAdv = try decoder.decode(
            TodoAdvanceResponse.self,
            from: Data(#"{"ok":true,"scopeKey":"k1","coordinatorId":"c1","sentCount":1}"#.utf8)
        )
        XCTAssertEqual(todoAdv.sentCount, 1)

        // 13. /coordinator/messages & 14. /coordinator/send & 15. /coordinator/cancel
        let messages = try decoder.decode(
            CoordinatorMessagesResponse.self,
            from: Data(#"{"ok":true,"scopeKey":"k1","coordinatorId":"c1","projectName":"APT","lsOnline":true,"waitingForUserLocked":false,"liveState":{"runState":"RUN_STATE_IDLE","isRunning":false},"activeActivity":"分析中","stepCount":3,"totalItems":3,"hasMore":false,"items":[{"id":"u1","kind":"user","text":"继续"},{"id":"t1","kind":"trace","activeHeader":"检查网关","durationSec":4,"entries":[{"kind":"tool","toolName":"read_file","label":"api-v1.mjs"}]},{"id":"r1","kind":"task_result","taskId":"thr-971","title":"[thr-971 Completed]","exitCode":0,"output":"Done"}]}"#.utf8)
        )
        XCTAssertEqual(messages.items.count, 3)
        XCTAssertEqual(messages.items[1].activeHeader, "检查网关")
        XCTAssertEqual(messages.items[2].exitCode, 0)

        let coordSend = try decoder.decode(
            CoordinatorSendResponse.self,
            from: Data(#"{"ok":true,"sent":true,"deduplicated":false,"idempotentReplay":false,"verifiedViaTranscript":true,"clientRequestId":"req-1","coordinatorId":"c1","sentAt":"2026-12-14T00:00:00Z"}"#.utf8)
        )
        XCTAssertEqual(coordSend.verifiedViaTranscript, true)

        let coordCancel = try decoder.decode(
            CoordinatorCancelResponse.self,
            from: Data(#"{"ok":true,"canceled":true,"alreadyIdle":false,"coordinatorId":"c1"}"#.utf8)
        )
        XCTAssertTrue(coordCancel.canceled)

        // 16. /tasks/dossier & 17. /tasks/action & 18. /tasks/dossier/action
        let dossier = try decoder.decode(
            TaskDossierResponse.self,
            from: Data(#"{"ok":true,"hostName":"Home-PC","scopeKey":"k1","lsOnline":false,"task":{"taskKey":"tsk-k1","localId":"tsk-083","scopeKey":"k1","coordinatorId":"c1","projectName":"APT","title":"远程模块","status":"active"},"dossier":{"exists":true,"briefPath":".agents/tasks/tsk-083.md","contentSha256":"deadbeef","todos":[{"todoIndex":0,"lineHash":"lh-1","text":"First todo","checked":false}],"hasTodosSection":true,"docs":[]}}"#.utf8)
        )
        XCTAssertEqual(dossier.dossier.todos.first?.index, 0)
        XCTAssertEqual(dossier.lsOnline, false)

        let tAction = try decoder.decode(
            TaskActionResponse.self,
            from: Data(#"{"ok":true,"action":"complete","scopeKey":"k1"}"#.utf8)
        )
        XCTAssertEqual(tAction.action, "complete")

        let dAction = try decoder.decode(
            TaskDossierActionResponse.self,
            from: Data(#"{"ok":true,"action":"toggle_todo","scopeKey":"k1","currentSha256":"cafebabe"}"#.utf8)
        )
        XCTAssertEqual(dAction.currentSha256, "cafebabe")

        // 19. v2 扩展 DTO：coordinator/messages.sideThreads + attachments, thread/messages, files/list
        let coordMsgsV2 = try decoder.decode(
            CoordinatorMessagesResponse.self,
            from: Data(#"{"ok":true,"scopeKey":"k1","coordinatorId":"c1","projectName":"APT","lsOnline":true,"waitingForUserLocked":false,"liveState":{"runState":"RUN_STATE_IDLE","isRunning":false},"sideThreads":[{"threadId":"thr-1","localId":"thr-009","conversationId":"conv-9","title":"渲染管线","status":"running","engine":"codex"}],"items":[{"id":"u2","kind":"user","text":"看附件","attachments":[{"name":"shot.jpg","mimeType":"image/jpeg","uri":"file:///repo/shot.jpg","category":"image"}]}]}"#.utf8)
        )
        XCTAssertEqual(coordMsgsV2.sideThreads.first?.localId, "thr-009")
        XCTAssertEqual(coordMsgsV2.items.first?.attachments?.first?.category, "image")

        let threadMsgs = try decoder.decode(
            ThreadMessagesResponse.self,
            from: Data(#"{"ok":true,"hostName":"Home-PC","lsOnline":true,"scopeKey":"k1","coordinatorId":"c1","threadId":"thr-1","localId":"thr-009","conversationId":"conv-9","title":"渲染管线","engine":"codex","status":"running","liveState":{"runState":"RUN_STATE_RUNNING","isRunning":true},"messages":[{"id":"m1","kind":"assistant","text":"Done"}]}"#.utf8)
        )
        XCTAssertEqual(threadMsgs.localId, "thr-009")
        XCTAssertEqual(threadMsgs.messages.count, 1)

        let filesList = try decoder.decode(
            FilesListResponse.self,
            from: Data(#"{"ok":true,"scopeKey":"k1","currentUri":"file:///repo","currentLabel":"/repo","parentUri":null,"roots":[{"label":"工作区","uri":"file:///repo"}],"entries":[{"name":"preview.mp4","kind":"file","size":1024,"mtimeMs":1700000,"mimeType":"video/mp4","category":"video","uri":"file:///repo/preview.mp4"}]}"#.utf8)
        )
        XCTAssertEqual(filesList.entries.first?.resolvedCategory, .video)
    }

    func testCoordinatorSendRequestContainsZeroForbiddenOverrideKeys() throws {
        let req = CoordinatorSendRequest(
            coordinatorId: "coord-1",
            workspaceKey: "scope-1",
            clientRequestId: "req-123",
            message: "Proceed with Phase 2",
            forceMode: .none
        )
        let data = try JSONEncoder().encode(req)
        let dict = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let forbiddenKeys = [
            "customAgentSpec", "custom_agent_spec", "model", "modelId", "modelEnum",
            "modelOrAlias", "modelAlias", "cascadeConfig", "cascade_config",
            "plannerConfig", "planner_config", "reasoningEffort", "effort",
        ]
        for key in forbiddenKeys {
            XCTAssertNil(dict[key], "CoordinatorSendRequest must never serialize forbidden key \(key)")
        }
        XCTAssertEqual(Set(dict.keys), ["coordinatorId", "workspaceKey", "clientRequestId", "message", "forceMode"])
    }

    func testErrorEnvelopeFallsBackFromCodeToErrorCode() throws {
        let gwError = try decoder.decode(
            RemoteAPIErrorEnvelope.self,
            from: Data(#"{"ok":false,"statusCode":403,"errorCode":"forbidden_readonly","error":"Blocked"}"#.utf8)
        )
        XCTAssertEqual(gwError.resolvedCode, "forbidden_readonly")

        let v1Error = try decoder.decode(
            RemoteAPIErrorEnvelope.self,
            from: Data(#"{"ok":false,"statusCode":409,"code":"COORDINATOR_BUSY","errorCode":"COORDINATOR_BUSY","runState":"RUN_STATE_RUNNING"}"#.utf8)
        )
        XCTAssertEqual(v1Error.resolvedCode, "COORDINATOR_BUSY")
    }

    func testAPTRemoteClientEnforcesGatewayHeadersAndZeroWriteQuery() async throws {
        let hostId = UUID()
        let vault = InMemoryTokenVault(initialTokens: [hostId: "aptr_valid_token_123456789012345678901234"])
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = APTRemoteClient(tokenVault: vault, session: session)

        let capturedRequest = LockedBox<URLRequest?>(nil)

        StubURLProtocol.handlerBox.set { req in
            capturedRequest.set(req)
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"req-1","coordinatorId":"c1","sentAt":"2026-12-14T00:00:00Z"}"#.utf8))
        }
        defer { StubURLProtocol.handlerBox.set(nil) }

        let host = HostProfile(id: hostId, name: "Home", origin: "https://home.tailnet.ts.net", role: .control, deviceId: "dev_1")
        _ = try await client.sendCoordinatorMessage(
            host: host,
            request: CoordinatorSendRequest(
                coordinatorId: "c1",
                workspaceKey: "k1",
                clientRequestId: "req-1",
                message: "hello"
            )
        )

        let req = try XCTUnwrap(capturedRequest.get())
        XCTAssertNil(req.url?.query)
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer aptr_valid_token_123456789012345678901234")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json; charset=utf-8")
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-APT-Remote-Client"), "ios")
        XCTAssertNil(req.value(forHTTPHeaderField: "Origin"))
        XCTAssertGreaterThanOrEqual(req.timeoutInterval, 35)
    }

    func testNoRedirectDelegateProxyHeaderFilteringAndOriginGuards() async throws {
        // 1. NoRedirectSessionDelegate 必须拦截全部 3xx 自动重定向
        let delegate = NoRedirectSessionDelegate()
        let baseSession = URLSession(configuration: .ephemeral)
        let originURL = URL(string: "https://home.tailnet.ts.net")!
        let redirectResp = try XCTUnwrap(
            HTTPURLResponse(
                url: originURL,
                statusCode: 302,
                httpVersion: "HTTP/1.1",
                headerFields: ["Location": "https://evil.example.com/steal"]
            )
        )
        let redirectReq = URLRequest(url: URL(string: "https://evil.example.com/steal")!)
        let followed = await delegate.urlSession(
            baseSession,
            task: baseSession.dataTask(with: originURL),
            willPerformHTTPRedirection: redirectResp,
            newRequest: redirectReq
        )
        XCTAssertNil(followed)

        // 2. APTRemoteClient 拒绝 302 响应与非回环明文 HTTP Origin
        let hostId = UUID()
        let vault = InMemoryTokenVault(initialTokens: [hostId: "aptr_valid_token_123456789012345678901234"])
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        let client = APTRemoteClient(tokenVault: vault, session: session)
        let host = HostProfile(id: hostId, name: "Home", origin: "https://home.tailnet.ts.net", role: .control, deviceId: "dev_1")

        StubURLProtocol.handlerBox.set { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 302, httpVersion: nil, headerFields: ["Location": "https://evil.example.com"])!
            return (resp, Data())
        }
        defer { StubURLProtocol.handlerBox.set(nil) }

        do {
            _ = try await client.health(origin: originURL, hostId: hostId)
            XCTFail("Expected 302 redirect_forbidden error")
        } catch let err as APTRemoteError {
            XCTAssertEqual(err, .forbidden(code: "redirect_forbidden", message: "服务端重定向已被安全策略拦截"))
        }

        // 非合法 Origin 在发起 health 请求前即被阻断
        do {
            _ = try await client.health(origin: URL(string: "http://192.168.1.25:47821")!, hostId: hostId)
            XCTFail("Expected invalidOrigin error")
        } catch let err as APTRemoteError {
            guard case .invalidOrigin = err else {
                return XCTFail("Expected .invalidOrigin, got \(err)")
            }
        }

        // 3. Bridge 代发请求仅放行头白名单，且从响应中剥离 Set-Cookie
        let capturedProxyReq = LockedBox<URLRequest?>(nil)
        StubURLProtocol.handlerBox.set { req in
            capturedProxyReq.set(req)
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: [
                    "Content-Type": "application/json",
                    "Set-Cookie": "secret_sid=abc; HttpOnly",
                    "X-Custom-Safe": "1",
                ]
            )!
            return (resp, Data(#"{"ok":true}"#.utf8))
        }

        let proxyResp = try await client.proxyRawRequest(
            host: host,
            relativePathAndQuery: "/api/state",
            method: "GET",
            headers: [
                "Accept": "application/json",
                "If-None-Match": "etag-1",
                "X-Forwarded-For": "1.2.3.4",
                "X-APT-Remote-Client": "spoofed",
                "Content-Length": "999",
            ],
            bodyData: nil
        )
        let sentProxy = try XCTUnwrap(capturedProxyReq.get())
        XCTAssertEqual(sentProxy.value(forHTTPHeaderField: "Accept"), "application/json")
        XCTAssertEqual(sentProxy.value(forHTTPHeaderField: "If-None-Match"), "etag-1")
        XCTAssertEqual(sentProxy.value(forHTTPHeaderField: "X-APT-Remote-Client"), "ios")
        XCTAssertNil(sentProxy.value(forHTTPHeaderField: "X-Forwarded-For"))
        XCTAssertNil(sentProxy.value(forHTTPHeaderField: "Content-Length"))
        XCTAssertNil(proxyResp.headers["set-cookie"])
        XCTAssertNil(proxyResp.headers["set-cookie2"])
        XCTAssertEqual(proxyResp.headers["x-custom-safe"], "1")

        // 4. 非 HTTPURLResponse 必须失败，绝不假装 200
        let nonHttpConfig = URLSessionConfiguration.ephemeral
        nonHttpConfig.protocolClasses = [NonHTTPResponseURLProtocol.self]
        let nonHttpClient = APTRemoteClient(tokenVault: vault, session: URLSession(configuration: nonHttpConfig))
        do {
            _ = try await nonHttpClient.health(origin: originURL, hostId: hostId)
            XCTFail("Expected transport error for non-HTTP response")
        } catch let err as APTRemoteError {
            guard case .transport = err else {
                return XCTFail("Expected .transport, got \(err)")
            }
        }

        // 5. >64 KB 消息在客户端即阻断，不触发网络请求
        do {
            _ = try await client.sendCoordinatorMessage(
                host: host,
                request: CoordinatorSendRequest(
                    coordinatorId: "c1",
                    workspaceKey: "k1",
                    clientRequestId: "req-over",
                    message: String(repeating: "x", count: 65_537)
                )
            )
            XCTFail("Expected 400 message_too_large")
        } catch let err as APTRemoteError {
            guard case .serverError(let status, let code, _, _) = err else {
                return XCTFail("Expected .serverError, got \(err)")
            }
            XCTAssertEqual(status, 400)
            XCTAssertEqual(code, "message_too_large")
        }
    }

    func testMinimalDecoderFallbacksStandardTimeoutAndOptionalTodoIndices() async throws {
        // 1. 验证全部 init(from:) 在省略 fallback 对应字段时安全解码且不触发 autoclosure 提前捕获 self
        let opt = try decoder.decode(DecisionOptionDTO.self, from: Data(#"{"id":"opt_1"}"#.utf8))
        XCTAssertEqual(opt.label, "opt_1")

        let dec = try decoder.decode(RemoteDecisionDTO.self, from: Data(#"{"id":"dec_fallback"}"#.utf8))
        XCTAssertEqual(dec.title, "dec_fallback")

        let task = try decoder.decode(RemoteTaskDTO.self, from: Data(#"{"localId":"tsk-099"}"#.utf8))
        XCTAssertEqual(task.title, "tsk-099")

        let revokedDevice = try decoder.decode(
            RemoteDeviceDTO.self,
            from: Data(#"{"id":"dev_r","revokedAt":"2026-12-14T00:00:00Z"}"#.utf8)
        )
        XCTAssertTrue(revokedDevice.isRevoked)

        // 2. 普通 GET 请求保持 12s 超时（不继承 Session 的 35s 长窗）
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let client = APTRemoteClient(tokenVault: InMemoryTokenVault(), session: URLSession(configuration: config))
        let capturedHealth = LockedBox<URLRequest?>(nil)
        StubURLProtocol.handlerBox.set { req in
            capturedHealth.set(req)
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"ok":true,"apiVersion":"v1","authRequired":false}"#.utf8))
        }
        defer { StubURLProtocol.handlerBox.set(nil) }

        _ = try await client.health(origin: URL(string: "https://home.tailnet.ts.net")!, hostId: nil)
        let healthReq = try XCTUnwrap(capturedHealth.get())
        XCTAssertEqual(healthReq.timeoutInterval, 12)

        // 3. MockAPTRemoteClient 兼容 nil todoIndices
        let mockClient = MockAPTRemoteClient()
        let host = HostProfile(id: UUID(), name: "Home", origin: "https://home.tailnet.ts.net", role: .control, deviceId: "d1")
        let advResp = try await mockClient.advanceTodos(
            host: host,
            request: TodoAdvanceRequest(coordinatorId: "c1", workspaceKey: "k1", taskId: "tsk-083", todoIndices: nil, todoLineHashes: nil, note: "continue")
        )
        XCTAssertTrue(advResp.ok)
        XCTAssertEqual(advResp.sentCount, 1)
    }

    func testRemoteSideThreadAndAttachmentRoundTripCodable() throws {
        // 验证 RemoteSideThreadDTO（含 displayId 别名 CodingKey）完整支持 Encode 与 Decode 往返
        let legacyAliasJSON = #"{"threadId":"t-9","displayId":"thr-009","conversationId":"conv-9","title":"渲染检查","status":"running","engine":"codex"}"#
        let decoded = try decoder.decode(RemoteSideThreadDTO.self, from: Data(legacyAliasJSON.utf8))
        XCTAssertEqual(decoded.threadId, "t-9")
        XCTAssertEqual(decoded.localId, "thr-009")
        XCTAssertEqual(decoded.conversationId, "conv-9")

        let encodedData = try JSONEncoder().encode(decoded)
        let redecoded = try decoder.decode(RemoteSideThreadDTO.self, from: encodedData)
        XCTAssertEqual(redecoded, decoded)

        let att = RemoteMessageAttachmentDTO(
            name: "shot.png",
            mimeType: "image/png",
            uri: "file:///C:/repo/shot.png",
            category: "image"
        )
        let attData = try JSONEncoder().encode(att)
        let redecodedAtt = try decoder.decode(RemoteMessageAttachmentDTO.self, from: attData)
        XCTAssertEqual(redecodedAtt, att)
    }

    func testCompactMessagesQueryAndDualItemsMessagesCompatibility() async throws {
        let hostId = UUID()
        let vault = InMemoryTokenVault(initialTokens: [hostId: "aptr_valid_token_123456789012345678901234"])
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let client = APTRemoteClient(tokenVault: vault, session: URLSession(configuration: config))
        let host = HostProfile(id: hostId, name: "Home", origin: "https://home.tailnet.ts.net", role: .control, deviceId: "dev_1")

        let capturedURLs = LockedBox<[URL]>([])
        StubURLProtocol.handlerBox.set { req in
            if let url = req.url {
                capturedURLs.mutate { $0.append(url) }
            }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if req.url?.path == "/_r/api/v1/coordinator/messages" {
                let json = #"{"ok":true,"scopeKey":"k1","coordinatorId":"c1","projectName":"APT","lsOnline":true,"waitingForUserLocked":false,"liveState":{"runState":"RUN_STATE_IDLE","isRunning":false},"items":[{"id":"m1","kind":"assistant","text":"Compact OK"}]}"#
                return (resp, Data(json.utf8))
            }
            let threadJson = #"{"ok":true,"hostName":"Home","lsOnline":true,"scopeKey":"k1","coordinatorId":"c1","threadId":"thr-1","localId":"thr-1","messages":[{"id":"tm1","kind":"assistant","text":"Thread OK"}]}"#
            return (resp, Data(threadJson.utf8))
        }
        defer { StubURLProtocol.handlerBox.set(nil) }

        let coordRes = try await client.fetchCoordinatorMessages(host: host, scopeKey: "k1", coordinatorId: "c1", limit: 80, refresh: false)
        XCTAssertEqual(coordRes.items.first?.text, "Compact OK")

        let threadRes = try await client.fetchThreadMessages(host: host, scopeKey: "k1", threadId: "thr-1", limit: 80)
        XCTAssertEqual(threadRes.messages.first?.text, "Thread OK")

        let urls = capturedURLs.get()
        XCTAssertEqual(urls.count, 2)
        for url in urls {
            let comps = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
            XCTAssertTrue(
                comps.queryItems?.contains(URLQueryItem(name: "compact", value: "1")) == true,
                "GET \(url.path) must explicitly include compact=1"
            )
        }

        // 兼容旧版服务端只返回 messages（不含 items）以及新版只返回 items 的情况
        let legacyCoord = try decoder.decode(
            CoordinatorMessagesResponse.self,
            from: Data(#"{"ok":true,"scopeKey":"k1","coordinatorId":"c1","projectName":"APT","lsOnline":true,"waitingForUserLocked":false,"liveState":{"runState":"RUN_STATE_IDLE","isRunning":false},"messages":[{"id":"legacy1","kind":"assistant","text":"Legacy messages"}]}"#.utf8)
        )
        XCTAssertEqual(legacyCoord.items.first?.text, "Legacy messages")

        let compactThread = try decoder.decode(
            ThreadMessagesResponse.self,
            from: Data(##"{"ok":true,"hostName":"Home","lsOnline":true,"scopeKey":"k1","coordinatorId":"c1","threadId":"thr-1","items":[{"id":"ti1","kind":"assistant","text":"Compact thread items"}]}"##.utf8)
        )
        XCTAssertEqual(compactThread.messages.first?.text, "Compact thread items")

        // 空数组 items: [] / messages: [] 不得遮蔽另一字段的非空消息数组 (thr-1036 P2-9)
        let emptyItemsNonEmptyMessages = try decoder.decode(
            CoordinatorMessagesResponse.self,
            from: Data(##"{"ok":true,"scopeKey":"k1","coordinatorId":"c1","projectName":"APT","lsOnline":true,"waitingForUserLocked":false,"liveState":{"runState":"RUN_STATE_IDLE","isRunning":false},"items":[],"messages":[{"id":"fallback1","kind":"assistant","text":"Fallback Coord"}]}"##.utf8)
        )
        XCTAssertEqual(emptyItemsNonEmptyMessages.items.first?.text, "Fallback Coord")

        let emptyMessagesNonEmptyItems = try decoder.decode(
            ThreadMessagesResponse.self,
            from: Data(##"{"ok":true,"hostName":"Home","lsOnline":true,"scopeKey":"k1","coordinatorId":"c1","threadId":"thr-1","messages":[],"items":[{"id":"fallback2","kind":"assistant","text":"Fallback Thread"}]}"##.utf8)
        )
        XCTAssertEqual(emptyMessagesNonEmptyItems.messages.first?.text, "Fallback Thread")
    }

    func testProxyRawRequestStripsDecompressedTransportHeadersAndCancelledRethrowsCancellationError() async throws {
        let hostId = UUID()
        let vault = InMemoryTokenVault(initialTokens: [hostId: "aptr_valid_token_123456789012345678901234"])
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let client = APTRemoteClient(tokenVault: vault, session: URLSession(configuration: config))
        let host = HostProfile(id: hostId, name: "Home", origin: "https://home.tailnet.ts.net", role: .control, deviceId: "dev_1")

        // 1. proxyRawRequest 透明解压后剔除过期 content-encoding / content-length / transfer-encoding / set-cookie (thr-1034 P2-3)
        StubURLProtocol.handlerBox.set { req in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: [
                    "Content-Type": "application/json",
                    "Content-Encoding": "gzip",
                    "Content-Length": "42",
                    "Transfer-Encoding": "chunked",
                    "Set-Cookie": "session=secret",
                    "X-APT-Custom": "preserved",
                ]
            )!
            return (resp, Data(##"{"ok":true}"##.utf8))
        }
        defer { StubURLProtocol.handlerBox.set(nil) }

        let proxied = try await client.proxyRawRequest(
            host: host,
            relativePathAndQuery: "/_r/api/v1/test",
            method: "GET",
            headers: [:],
            bodyData: nil
        )
        XCTAssertEqual(proxied.status, 200)
        XCTAssertEqual(proxied.headers["content-type"], "application/json")
        XCTAssertEqual(proxied.headers["x-apt-custom"], "preserved")
        XCTAssertNil(proxied.headers["content-encoding"])
        XCTAssertNil(proxied.headers["content-length"])
        XCTAssertNil(proxied.headers["transfer-encoding"])
        XCTAssertNil(proxied.headers["set-cookie"])

        // 2. URLError(.cancelled) 直接重抛 CancellationError，绝不伪装为 .transport (thr-1036 P1-1)
        StubURLProtocol.handlerBox.set { _ in
            throw URLError(.cancelled)
        }
        do {
            _ = try await client.fetchSummary(host: host)
            XCTFail("Expected CancellationError when URLError.cancelled occurs")
        } catch is CancellationError {
            // 符合预期
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }

    func testSinceStampQueryParameterAndUnchangedResponseDecodingCompatibility() async throws {
        let hostId = UUID()
        let vault = InMemoryTokenVault(initialTokens: [hostId: "aptr_valid_token_123456789012345678901234"])
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let client = APTRemoteClient(tokenVault: vault, session: URLSession(configuration: config))
        let host = HostProfile(id: hostId, name: "Home", origin: "https://home.tailnet.ts.net", role: .control, deviceId: "dev_1")

        let capturedURLs = LockedBox<[URL]>([])
        StubURLProtocol.handlerBox.set { req in
            if let url = req.url {
                capturedURLs.mutate { $0.append(url) }
            }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            if req.url?.path == "/_r/api/v1/coordinator/messages" {
                let json = ##"{"ok":true,"unchanged":true,"stamp":"coord-st-42","scopeKey":"k1","coordinatorId":"c1","projectName":"APT","lsOnline":true,"waitingForUserLocked":false,"liveState":{"runState":"RUN_STATE_RUNNING","isRunning":true,"activeToolLabel":"read_file","currentStepTitle":"读取代码"}}"##
                return (resp, Data(json.utf8))
            }
            let threadJson = ##"{"ok":true,"unchanged":true,"stamp":"thr-st-99","hostName":"Home","lsOnline":true,"scopeKey":"k1","coordinatorId":"c1","threadId":"thr-1","status":"running","liveState":{"runState":"RUN_STATE_RUNNING","isRunning":true,"currentStepTitle":"运行单测"}}"##
            return (resp, Data(threadJson.utf8))
        }
        defer { StubURLProtocol.handlerBox.set(nil) }

        let coordRes = try await client.fetchCoordinatorMessages(
            host: host,
            scopeKey: "k1",
            coordinatorId: "c1",
            limit: 80,
            refresh: false,
            sinceStamp: "coord-st-41"
        )
        XCTAssertEqual(coordRes.unchanged, true)
        XCTAssertEqual(coordRes.stamp, "coord-st-42")
        XCTAssertEqual(coordRes.liveState.isRunning, true)
        XCTAssertEqual(coordRes.liveState.activeToolLabel, "read_file")
        XCTAssertFalse(coordRes.hasSideThreadsField)
        XCTAssertTrue(coordRes.hasLiveStateField)

        let threadRes = try await client.fetchThreadMessages(
            host: host,
            scopeKey: "k1",
            threadId: "thr-1",
            limit: 80,
            sinceStamp: "thr-st-98"
        )
        XCTAssertEqual(threadRes.unchanged, true)
        XCTAssertEqual(threadRes.stamp, "thr-st-99")
        XCTAssertEqual(threadRes.status, "running")
        XCTAssertEqual(threadRes.liveState.currentStepTitle, "运行单测")
        XCTAssertTrue(threadRes.hasLiveStateField)
        XCTAssertTrue(threadRes.hasStatusField)

        // 手动全量（sinceStamp: nil）不附带 sinceStamp 查询参数
        _ = try await client.fetchCoordinatorMessages(
            host: host,
            scopeKey: "k1",
            coordinatorId: "c1",
            limit: 80,
            refresh: true,
            sinceStamp: nil
        )

        let urls = capturedURLs.get()
        XCTAssertEqual(urls.count, 3)
        let coordComps = try XCTUnwrap(URLComponents(url: urls[0], resolvingAgainstBaseURL: false))
        XCTAssertEqual(coordComps.queryItems?.first(where: { $0.name == "sinceStamp" })?.value, "coord-st-41")
        let threadComps = try XCTUnwrap(URLComponents(url: urls[1], resolvingAgainstBaseURL: false))
        XCTAssertEqual(threadComps.queryItems?.first(where: { $0.name == "sinceStamp" })?.value, "thr-st-98")
        let fullComps = try XCTUnwrap(URLComponents(url: urls[2], resolvingAgainstBaseURL: false))
        XCTAssertNil(fullComps.queryItems?.first(where: { $0.name == "sinceStamp" }))
        XCTAssertEqual(fullComps.queryItems?.first(where: { $0.name == "refresh" })?.value, "1")

        // 兼容旧版服务端响应（无 unchanged / stamp 字段）
        let legacyDecoded = try decoder.decode(
            CoordinatorMessagesResponse.self,
            from: Data(##"{"ok":true,"scopeKey":"k1","coordinatorId":"c1","projectName":"APT","lsOnline":true,"waitingForUserLocked":false,"liveState":{"runState":"RUN_STATE_IDLE","isRunning":false},"items":[]}"##.utf8)
        )
        XCTAssertNil(legacyDecoded.unchanged)
        XCTAssertNil(legacyDecoded.stamp)
        XCTAssertTrue(legacyDecoded.hasLsOnlineField)

        // 精简 unchanged 帧省略 lsOnline 时须准确识别 hasLsOnlineField == false（防误锁输入框）
        let minimalUnchangedCoord = try decoder.decode(
            CoordinatorMessagesResponse.self,
            from: Data(##"{"ok":true,"unchanged":true,"stamp":"s-min"}"##.utf8)
        )
        XCTAssertFalse(minimalUnchangedCoord.hasLsOnlineField)
        XCTAssertFalse(minimalUnchangedCoord.hasLiveStateField)
        XCTAssertFalse(minimalUnchangedCoord.hasSideThreadsField)

        let minimalUnchangedThread = try decoder.decode(
            ThreadMessagesResponse.self,
            from: Data(##"{"ok":true,"unchanged":true,"stamp":"ts-min"}"##.utf8)
        )
        XCTAssertFalse(minimalUnchangedThread.hasLsOnlineField)
        XCTAssertFalse(minimalUnchangedThread.hasStatusField)
    }
}

private final class NonHTTPResponseURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let resp = URLResponse(url: url, mimeType: "text/plain", expectedContentLength: 0, textEncodingName: nil)
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data())
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

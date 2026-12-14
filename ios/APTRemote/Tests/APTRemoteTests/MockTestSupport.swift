import Foundation
@testable import APTRemote

final class LockedBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Value

    init(_ initial: Value) {
        self.storage = initial
    }

    func get() -> Value {
        lock.withLock { storage }
    }

    func set(_ newValue: Value) {
        lock.withLock { storage = newValue }
    }

    @discardableResult
    func mutate<R>(_ block: (inout Value) -> R) -> R {
        lock.withLock { block(&storage) }
    }
}

final class MockAPTRemoteClient: APTRemoteClientProtocol, @unchecked Sendable {
    private let lock = NSLock()

    var summaryHandler: @Sendable (HostProfile) async throws -> HostSummaryResponse = { host in
        HostSummaryResponse(
            hostName: host.name,
            lsOnline: true,
            apiRevision: 42,
            projectCount: 1,
            activeThreadCount: 1,
            runningThreadCount: 0,
            pendingDecisionCount: 0,
            openTodoCount: 1,
            projects: [
                ProjectSummaryDTO(
                    scopeKey: "/repo/demo",
                    coordinatorId: "coord-1",
                    projectId: "proj-1",
                    projectName: "DemoRepo",
                    workspacePath: "/repo/demo",
                    defaultBranch: "dev",
                    activeThreadCount: 1,
                    openTodoCount: 1
                ),
            ]
        )
    }

    var decisionsHandler: @Sendable (HostProfile, String?, String?) async throws -> DecisionsResponse = { host, _, _ in
        let json = """
        {"ok":true,"hostName":"\(host.name)","lsOnline":true,"total":0,"decisions":[]}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(DecisionsResponse.self, from: json)
    }

    var tasksHandler: @Sendable (HostProfile) async throws -> TasksListResponse = { _ in
        let json = """
        {"ok":true,"total":0,"tasks":[]}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(TasksListResponse.self, from: json)
    }

    var messagesHandler: @Sendable (HostProfile, String?, String, Int, Bool) async throws -> CoordinatorMessagesResponse = { _, scopeKey, coordId, _, _ in
        CoordinatorMessagesResponse(
            scopeKey: scopeKey ?? "/repo/demo",
            coordinatorId: coordId,
            projectName: "DemoRepo",
            lsOnline: true,
            waitingForUserLocked: false,
            liveState: CoordinatorLiveDTO(conversationId: coordId, runState: "RUN_STATE_IDLE", isRunning: false)
        )
    }

    var messagesWithStampHandler: (@Sendable (HostProfile, String?, String, Int, Bool, String?) async throws -> CoordinatorMessagesResponse)?

    var sendHandler: @Sendable (HostProfile, CoordinatorSendRequest) async throws -> CoordinatorSendResponse = { _, req in
        let json = """
        {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"\(req.coordinatorId)","sentAt":"2026-12-14T00:00:00Z"}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(CoordinatorSendResponse.self, from: json)
    }

    var cancelHandler: @Sendable (HostProfile, CoordinatorCancelRequest) async throws -> CoordinatorCancelResponse = { _, req in
        let json = """
        {"ok":true,"canceled":true,"alreadyIdle":false,"coordinatorId":"\(req.coordinatorId)"}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(CoordinatorCancelResponse.self, from: json)
    }

    var threadMessagesHandler: @Sendable (HostProfile, String, String, Int) async throws -> ThreadMessagesResponse = { host, scopeKey, threadId, _ in
        ThreadMessagesResponse(
            hostName: host.name,
            lsOnline: true,
            scopeKey: scopeKey,
            coordinatorId: "coord-1",
            threadId: threadId,
            localId: threadId,
            conversationId: "conv-\(threadId)",
            title: "Worker \(threadId)",
            engine: "codex",
            status: "idle",
            liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
            messages: []
        )
    }

    var threadMessagesWithStampHandler: (@Sendable (HostProfile, String, String, Int, String?) async throws -> ThreadMessagesResponse)?

    var threadSendHandler: @Sendable (HostProfile, ThreadSendRequest) async throws -> ThreadSendResponse = { _, req in
        let json = """
        {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\(req.clientRequestId)","threadId":"\(req.threadId)","sentAt":"2026-12-14T00:00:00Z"}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(ThreadSendResponse.self, from: json)
    }

    var filesListHandler: @Sendable (HostProfile, String, String?) async throws -> FilesListResponse = { _, scopeKey, uri in
        FilesListResponse(
            scopeKey: scopeKey,
            currentUri: uri ?? "file:///repo/demo",
            currentLabel: "/repo/demo",
            parentUri: nil,
            roots: [RemoteFileRootDTO(label: "工作区根目录", uri: "file:///repo/demo")],
            entries: []
        )
    }

    var streamFileHandler: @Sendable (HostProfile, String, String, Int) async throws -> (data: Data, mimeType: String?) = { _, _, _, _ in
        (Data("mock-file-content".utf8), "text/plain")
    }

    var dossierFetchHandler: @Sendable (HostProfile, String?, String?, String) async throws -> TaskDossierResponse = { host, scopeKey, coordId, taskId in
        let tk = RemoteTaskDTO(
            taskKey: taskId,
            localId: "tsk-001",
            scopeKey: scopeKey ?? "/repo/demo",
            coordinatorId: coordId ?? "coord-1",
            projectName: "DemoRepo",
            title: "Task 1",
            status: .active
        )
        let ds = TaskDossierDTO(
            exists: true,
            briefPath: ".agents/tasks/tsk-001.md",
            contentSha256: String(repeating: "a", count: 64),
            roadmapSummary: TaskRoadmapSummaryDTO(done: 0, total: 1, nextTodo: "Step 1"),
            todos: [TaskTodoItemDTO(index: 0, lineHash: "lh1", text: "Step 1", checked: false)],
            hasTodosSection: true
        )
        return TaskDossierResponse(
            hostName: host.name,
            scopeKey: scopeKey ?? "/repo/demo",
            coordinatorId: coordId,
            projectName: "DemoRepo",
            lsOnline: true,
            task: tk,
            dossier: ds
        )
    }

    var taskActionHandler: @Sendable (HostProfile, TaskActionRequest) async throws -> TaskActionResponse = { _, req in
        let tk = RemoteTaskDTO(
            taskKey: req.taskId ?? "tsk-001",
            localId: "tsk-001",
            scopeKey: req.workspaceKey,
            coordinatorId: req.coordinatorId,
            projectName: "DemoRepo",
            title: req.title ?? "Task 1",
            status: req.action == .complete ? .completed : (req.action == .archive ? .archived : .active)
        )
        return TaskActionResponse(ok: true, action: req.action.rawValue, scopeKey: req.workspaceKey, task: tk)
    }

    var dossierActionHandler: @Sendable (HostProfile, TaskDossierActionRequest) async throws -> TaskDossierActionResponse = { _, req in
        let ds = TaskDossierDTO(
            exists: true,
            briefPath: ".agents/tasks/tsk-001.md",
            contentSha256: String(repeating: "b", count: 64),
            roadmapSummary: TaskRoadmapSummaryDTO(done: 1, total: 1, nextTodo: nil),
            todos: [TaskTodoItemDTO(index: 0, lineHash: "lh1", text: "Step 1", checked: req.checked ?? true)],
            hasTodosSection: true
        )
        return TaskDossierActionResponse(
            ok: true,
            action: req.action.rawValue,
            scopeKey: req.workspaceKey,
            task: nil,
            dossier: ds,
            currentSha256: ds.contentSha256,
            sentCount: req.action == .advanceTodos ? 1 : nil
        )
    }

    var uploadDiagnosticsHandler: @Sendable (HostProfile, Data) async throws -> ClientDiagnosticsUploadResponse = { _, data in
        let decoded = try? JSONDecoder().decode(ClientDiagnosticsUploadPayload.self, from: data)
        return ClientDiagnosticsUploadResponse(
            ok: true,
            reportId: "diag_20261215T001022Z_a1b2c3d4e5f6",
            receivedAt: "2026-12-15T00:10:22.123Z",
            schemaVersion: decoded?.schemaVersion ?? 1,
            storedEvents: decoded?.events.count ?? 0,
            storedBytes: data.count,
            scrubbedCount: decoded?.ringStats?.clientScrubbedCount ?? 0,
            truncatedCount: 0,
            droppedUnknownFields: 0,
            droppedEvents: 0,
            rotatedFiles: 0,
            fileName: "diag_20261215T001022Z_a1b2c3d4e5f6.json"
        )
    }

    var proxyHandler: @Sendable (HostProfile, String, String, [String: String], Data?) async throws -> RawHTTPBridgeResponse = { _, path, _, _, _ in
        let payload = "{\"ok\":true,\"path\":\"\(path)\"}".data(using: .utf8)!
        return RawHTTPBridgeResponse(status: 200, statusText: "OK", headers: ["content-type": "application/json"], bodyData: payload)
    }

    private var _recordedProxyPaths: [String] = []
    private var _recordedSendRequests: [CoordinatorSendRequest] = []
    private var _recordedThreadSendRequests: [ThreadSendRequest] = []
    private var _recordedDossierActions: [TaskDossierActionRequest] = []
    private var _recordedTaskActions: [TaskActionRequest] = []
    private var _recordedAdvanceTodoRequests: [TodoAdvanceRequest] = []
    private var _recordedResolveDecisionRequests: [DecisionResolveRequest] = []
    private var _recordedCoordinatorSinceStamps: [String?] = []
    private var _recordedThreadSinceStamps: [String?] = []
    private var _recordedDiagnosticUploads: [Data] = []

    var recordedProxyPaths: [String] { lock.withLock { _recordedProxyPaths } }
    var recordedSendRequests: [CoordinatorSendRequest] { lock.withLock { _recordedSendRequests } }
    var recordedThreadSendRequests: [ThreadSendRequest] { lock.withLock { _recordedThreadSendRequests } }
    var recordedDossierActions: [TaskDossierActionRequest] { lock.withLock { _recordedDossierActions } }
    var recordedTaskActions: [TaskActionRequest] { lock.withLock { _recordedTaskActions } }
    var recordedAdvanceTodoRequests: [TodoAdvanceRequest] { lock.withLock { _recordedAdvanceTodoRequests } }
    var recordedResolveDecisionRequests: [DecisionResolveRequest] { lock.withLock { _recordedResolveDecisionRequests } }
    var recordedCoordinatorSinceStamps: [String?] { lock.withLock { _recordedCoordinatorSinceStamps } }
    var recordedThreadSinceStamps: [String?] { lock.withLock { _recordedThreadSinceStamps } }
    var recordedDiagnosticUploads: [Data] { lock.withLock { _recordedDiagnosticUploads } }

    func recordProxyPath(_ path: String) {
        lock.withLock { _recordedProxyPaths.append(path) }
    }

    func health(origin: URL, hostId: UUID?) async throws -> HealthResponse {
        let data = #"{"ok":true,"apiVersion":"v1","authRequired":false,"lsOnline":true,"apiRevision":42,"hostName":"MockHost"}"#.data(using: .utf8)!
        return try JSONDecoder().decode(HealthResponse.self, from: data)
    }

    func redeemPairing(origin: URL, request: RedeemPairingRequest) async throws -> RedeemPairingResponse {
        let json = """
        {
          "ok": true,
          "token": "aptr_mock_token_123456789012345678901234",
          "device": {"id":"dev_1","name":"\(request.deviceName)","platform":"ios","role":"control","createdAt":"2026-12-14T00:00:00Z","expiresAtMs":9999999999999,"isExpired":false,"lastSeenAt":"","lastIp":"","isRevoked":false,"userAgent":""},
          "hostName": "MockHost",
          "apiRev": 42,
          "role": "control"
        }
        """.data(using: .utf8)!
        return try JSONDecoder().decode(RedeemPairingResponse.self, from: json)
    }

    func fetchSession(host: HostProfile) async throws -> SessionResponse {
        let json = """
        {"ok":true,"device":{"id":"dev_1","name":"iPhone","role":"\(host.role.rawValue)"},"role":"\(host.role.rawValue)","authMode":"bearer","hostName":"\(host.name)","apiRev":42}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(SessionResponse.self, from: json)
    }

    func fetchDevices(host: HostProfile) async throws -> DevicesResponse {
        let json = #"{"ok":true,"devices":[]}"#.data(using: .utf8)!
        return try JSONDecoder().decode(DevicesResponse.self, from: json)
    }

    func revokeDevice(host: HostProfile, request: RevokeDeviceRequest) async throws -> RevokeDeviceResponse {
        let json = #"{"ok":true,"revoked":true,"selfRevoked":true}"#.data(using: .utf8)!
        return try JSONDecoder().decode(RevokeDeviceResponse.self, from: json)
    }

    func fetchSummary(host: HostProfile) async throws -> HostSummaryResponse {
        try await summaryHandler(host)
    }

    func fetchProjects(host: HostProfile, activeCoordinatorId: String?) async throws -> ProjectsResponse {
        let json = #"{"ok":true,"hostName":"Mock","lsOnline":true,"apiRevision":42,"probedCoordinatorIds":[],"projects":[]}"#.data(using: .utf8)!
        return try JSONDecoder().decode(ProjectsResponse.self, from: json)
    }

    func fetchDecisions(host: HostProfile, scopeKey: String?, coordinatorId: String?) async throws -> DecisionsResponse {
        try await decisionsHandler(host, scopeKey, coordinatorId)
    }

    func resolveDecision(host: HostProfile, request: DecisionResolveRequest) async throws -> DecisionResolveResponse {
        lock.withLock { _recordedResolveDecisionRequests.append(request) }
        let json = #"{"ok":true,"action":"dismiss"}"#.data(using: .utf8)!
        return try JSONDecoder().decode(DecisionResolveResponse.self, from: json)
    }

    func fetchTasks(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String?,
        status: String?,
        includeArchived: Bool,
        includeThreads: Bool,
        taskId: String?
    ) async throws -> TasksListResponse {
        try await tasksHandler(host)
    }

    func dispatchThread(host: HostProfile, request: DispatchThreadRequest) async throws -> DispatchThreadResponse {
        let json = """
        {"ok":true,"engine":"\(request.engine?.rawValue ?? "codex")","scopeKey":"\(request.workspaceKey)","coordinatorId":"\(request.coordinatorId)"}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(DispatchThreadResponse.self, from: json)
    }

    func advanceTodos(host: HostProfile, request: TodoAdvanceRequest) async throws -> TodoAdvanceResponse {
        lock.withLock { _recordedAdvanceTodoRequests.append(request) }
        let json = #"{"ok":true,"sentCount":\#(max(1, request.todoIndices?.count ?? 0))}"#.data(using: .utf8)!
        return try JSONDecoder().decode(TodoAdvanceResponse.self, from: json)
    }

    func fetchCoordinatorMessages(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String,
        limit: Int = 50,
        refresh: Bool = false,
        sinceStamp: String?
    ) async throws -> CoordinatorMessagesResponse {
        lock.withLock { _recordedCoordinatorSinceStamps.append(sinceStamp) }
        if let handler = messagesWithStampHandler {
            return try await handler(host, scopeKey, coordinatorId, limit, refresh, sinceStamp)
        }
        return try await messagesHandler(host, scopeKey, coordinatorId, limit, refresh)
    }

    func sendCoordinatorMessage(host: HostProfile, request: CoordinatorSendRequest) async throws -> CoordinatorSendResponse {
        lock.withLock { _recordedSendRequests.append(request) }
        return try await sendHandler(host, request)
    }

    func cancelCoordinator(host: HostProfile, request: CoordinatorCancelRequest) async throws -> CoordinatorCancelResponse {
        try await cancelHandler(host, request)
    }

    func fetchThreadMessages(
        host: HostProfile,
        scopeKey: String,
        threadId: String,
        limit: Int = 80,
        sinceStamp: String?
    ) async throws -> ThreadMessagesResponse {
        lock.withLock { _recordedThreadSinceStamps.append(sinceStamp) }
        if let handler = threadMessagesWithStampHandler {
            return try await handler(host, scopeKey, threadId, limit, sinceStamp)
        }
        return try await threadMessagesHandler(host, scopeKey, threadId, limit)
    }

    func sendThreadMessage(host: HostProfile, request: ThreadSendRequest) async throws -> ThreadSendResponse {
        lock.withLock { _recordedThreadSendRequests.append(request) }
        return try await threadSendHandler(host, request)
    }

    func fetchFilesList(host: HostProfile, scopeKey: String, uri: String?) async throws -> FilesListResponse {
        try await filesListHandler(host, scopeKey, uri)
    }

    func fetchStreamFileData(
        host: HostProfile,
        scopeKey: String,
        uri: String,
        maxBytes: Int
    ) async throws -> (data: Data, mimeType: String?) {
        try await streamFileHandler(host, scopeKey, uri, maxBytes)
    }

    func fetchTaskDossier(
        host: HostProfile,
        scopeKey: String?,
        coordinatorId: String?,
        taskId: String
    ) async throws -> TaskDossierResponse {
        try await dossierFetchHandler(host, scopeKey, coordinatorId, taskId)
    }

    func performTaskAction(host: HostProfile, request: TaskActionRequest) async throws -> TaskActionResponse {
        lock.withLock { _recordedTaskActions.append(request) }
        return try await taskActionHandler(host, request)
    }

    func performTaskDossierAction(host: HostProfile, request: TaskDossierActionRequest) async throws -> TaskDossierActionResponse {
        lock.withLock { _recordedDossierActions.append(request) }
        return try await dossierActionHandler(host, request)
    }

    func uploadClientDiagnostics(host: HostProfile, payloadData: Data) async throws -> ClientDiagnosticsUploadResponse {
        lock.withLock { _recordedDiagnosticUploads.append(payloadData) }
        return try await uploadDiagnosticsHandler(host, payloadData)
    }

    func proxyRawRequest(
        host: HostProfile,
        relativePathAndQuery: String,
        method: String,
        headers: [String: String],
        bodyData: Data?
    ) async throws -> RawHTTPBridgeResponse {
        recordProxyPath(relativePathAndQuery)
        return try await proxyHandler(host, relativePathAndQuery, method, headers, bodyData)
    }
}

final class StubURLProtocol: URLProtocol {
    static let handlerBox = LockedBox<(@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?>(nil)

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handlerBox.get() else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

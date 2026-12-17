import XCTest
@testable import APTRemote

final class IdempotencyKeyManagerTests: XCTestCase {
    func testSameMessageReusesKeyAndSurvivesReloadWhileEditedMessageRotatesKey() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-idem-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let storeURL = tempDir.appendingPathComponent("pending.json")
        let hostId = UUID()
        let coordId = "coord-idem-1"
        let now = Date()

        let mgr1 = IdempotencyKeyManager(storageURL: storeURL, ttlSeconds: 300)
        let key1 = await mgr1.resolveClientRequestId(
            hostId: hostId,
            coordinatorId: coordId,
            message: "  Hello\r\nWorld  ",
            now: now
        )
        // CRLF/空格归一化后等价正文复用同一 clientRequestId
        let key2 = await mgr1.resolveClientRequestId(
            hostId: hostId,
            coordinatorId: coordId,
            message: "Hello\nWorld",
            now: now.addingTimeInterval(30)
        )
        XCTAssertEqual(key1, key2)

        // 重建实例从磁盘加载仍复用同一个 key
        let mgrReloaded = IdempotencyKeyManager(storageURL: storeURL, ttlSeconds: 300)
        let keyReloaded = await mgrReloaded.resolveClientRequestId(
            hostId: hostId,
            coordinatorId: coordId,
            message: "Hello\nWorld",
            now: now.addingTimeInterval(45)
        )
        XCTAssertEqual(key1, keyReloaded)

        // 一旦编辑正文，必须立即换发新 UUID v4，避免 409 IDEMPOTENCY_KEY_CONFLICT
        let keyEdited = await mgrReloaded.resolveClientRequestId(
            hostId: hostId,
            coordinatorId: coordId,
            message: "Hello\nUpdated World",
            now: now.addingTimeInterval(50)
        )
        XCTAssertNotEqual(key1, keyEdited)
        XCTAssertNotNil(UUID(uuidString: keyEdited))

        // 409 conflict 失效后签发新键
        await mgrReloaded.invalidateOnConflict(hostId: hostId, coordinatorId: coordId)
        let keyAfterConflict = await mgrReloaded.resolveClientRequestId(
            hostId: hostId,
            coordinatorId: coordId,
            message: "Hello\nUpdated World",
            now: now.addingTimeInterval(55)
        )
        XCTAssertNotEqual(keyEdited, keyAfterConflict)

        // 投递完成后清除记录
        await mgrReloaded.markDelivered(hostId: hostId, coordinatorId: coordId)
        let recordAfterDone = await mgrReloaded.currentRecord(hostId: hostId, coordinatorId: coordId)
        XCTAssertNil(recordAfterDone)
    }

    func testDefault60SecondCooldownWindowReusesWithin59sAndRotatesAfter61s() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-idem-ttl-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let mgr = IdempotencyKeyManager(storageURL: tempDir.appendingPathComponent("pending.json"))
        let hostId = UUID()
        let coordId = "coord-ttl-1"
        let now = Date()

        let key0 = await mgr.resolveClientRequestId(hostId: hostId, coordinatorId: coordId, message: "Deploy check", now: now)
        let key59 = await mgr.resolveClientRequestId(hostId: hostId, coordinatorId: coordId, message: "Deploy check", now: now.addingTimeInterval(59))
        XCTAssertEqual(key0, key59)

        // 超过服务端 60 秒默认去重冷却窗后自动签发新键
        let key61 = await mgr.resolveClientRequestId(hostId: hostId, coordinatorId: coordId, message: "Deploy check", now: now.addingTimeInterval(61))
        XCTAssertNotEqual(key0, key61)
    }

    func testAttachmentDigestChangeRotatesClientRequestId() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-idem-att-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let mgr = IdempotencyKeyManager(storageURL: tempDir.appendingPathComponent("pending.json"))
        let hostId = UUID()
        let coordId = "coord-att-1"
        let now = Date()

        let keyA = await mgr.resolveClientRequestId(
            hostId: hostId,
            coordinatorId: coordId,
            message: "Check image",
            attachmentDigests: ["sha_img_1"],
            now: now
        )
        let keySame = await mgr.resolveClientRequestId(
            hostId: hostId,
            coordinatorId: coordId,
            message: "Check image",
            attachmentDigests: ["sha_img_1"],
            now: now.addingTimeInterval(10)
        )
        XCTAssertEqual(keyA, keySame)

        let keyChangedAtt = await mgr.resolveClientRequestId(
            hostId: hostId,
            coordinatorId: coordId,
            message: "Check image",
            attachmentDigests: ["sha_img_2"],
            now: now.addingTimeInterval(15)
        )
        XCTAssertNotEqual(keyA, keyChangedAtt)
    }
}

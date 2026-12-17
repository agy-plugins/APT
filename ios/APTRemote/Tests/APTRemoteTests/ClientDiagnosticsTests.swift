import CryptoKit
import Foundation
import UIKit
import XCTest
@testable import APTRemote

final class ClientDiagnosticsTests: XCTestCase {
    // MARK: - 1. 并发环形缓冲写入、单调 seq、300 条与 128 KB 双上限淘汰及 clear()

    func testConcurrentTaskGroupWritesMonotonicSeqDualEvictionAndClear() async {
        // 1.1 TaskGroup 并发写入 350 条触发 300 条上限淘汰
        let countStore = ClientDiagnosticsStore(maxEvents: 300, maxBytes: 128 * 1024, enableOSLog: false)
        await withTaskGroup(of: Void.self) { group in
            for i in 1...350 {
                group.addTask {
                    _ = await countStore.recordAndWait(
                        level: .info,
                        category: .polling,
                        event: "poll_tick_\(i)",
                        routeTemplate: "/_r/api/v1/summary",
                        method: "GET",
                        httpStatus: 200,
                        durationMs: i
                    )
                }
            }
        }

        let statsAfterCount = await countStore.snapshotStats()
        let eventsAfterCount = await countStore.snapshotEvents()
        XCTAssertEqual(statsAfterCount.capacityEvents, 300)
        XCTAssertEqual(statsAfterCount.capacityBytes, 128 * 1024)
        XCTAssertEqual(statsAfterCount.bufferedEvents, 300)
        XCTAssertEqual(statsAfterCount.totalRecorded, 350)
        XCTAssertEqual(statsAfterCount.evictedByCount, 50)
        XCTAssertEqual(eventsAfterCount.count, 300)

        var prevSeq = 0
        for ev in eventsAfterCount {
            XCTAssertGreaterThan(ev.seq, prevSeq)
            prevSeq = ev.seq
        }
        XCTAssertEqual(eventsAfterCount.last?.seq, 350)

        // 1.2 clear() 重置计数与缓冲，并支持后续单调继续递增
        await countStore.clear()
        let statsAfterClear = await countStore.snapshotStats()
        let eventsAfterClear = await countStore.snapshotEvents()
        XCTAssertEqual(statsAfterClear.bufferedEvents, 0)
        XCTAssertEqual(statsAfterClear.bufferedBytes, 0)
        XCTAssertEqual(statsAfterClear.totalRecorded, 0)
        XCTAssertEqual(statsAfterClear.evictedByCount, 0)
        XCTAssertEqual(statsAfterClear.evictedByBytes, 0)
        XCTAssertTrue(eventsAfterClear.isEmpty)

        // 1.3 字节上限（128 KB 默认契约 & 自定义字节上限）淘汰
        let byteStore = ClientDiagnosticsStore(maxEvents: 300, maxBytes: 1200, enableOSLog: false)
        for i in 1...20 {
            _ = await byteStore.recordAndWait(
                level: .warn,
                category: .network,
                event: "slow_req_\(i)",
                routeTemplate: "/_r/api/v1/coordinator/messages",
                method: "GET",
                httpStatus: 200,
                durationMs: 2000 + i,
                meta: ["note": .string(String(repeating: "note ", count: 16))]
            )
        }
        let byteStats = await byteStore.snapshotStats()
        let byteEvents = await byteStore.snapshotEvents()
        XCTAssertLessThanOrEqual(byteStats.bufferedBytes, 1200)
        XCTAssertLessThan(byteStats.bufferedEvents, 20)
        XCTAssertGreaterThan(byteStats.evictedByBytes, 0)
        XCTAssertEqual(byteEvents.last?.event, "slow_req_20")

        // 1.4 单条超大事件早拦截：绝不清空既有合法历史
        let guardStore = ClientDiagnosticsStore(maxEvents: 50, maxBytes: 500, enableOSLog: false)
        _ = await guardStore.recordAndWait(level: .info, category: .polling, event: "keep_1")
        _ = await guardStore.recordAndWait(level: .info, category: .polling, event: "keep_2")
        let keptBefore = await guardStore.snapshotEvents()
        XCTAssertEqual(keptBefore.count, 2)
        let rejectedGiant = await guardStore.recordAndWait(
            level: .error,
            category: .network,
            event: "giant_event",
            meta: [
                "k1": .string(String(repeating: "word ", count: 24)),
                "k2": .string(String(repeating: "item ", count: 24)),
                "k3": .string(String(repeating: "data ", count: 24)),
                "k4": .string(String(repeating: "line ", count: 24)),
            ]
        )
        XCTAssertNil(rejectedGiant)
        let keptAfter = await guardStore.snapshotEvents()
        XCTAssertEqual(keptAfter.map(\.event), ["keep_1", "keep_2"])
        let guardStats = await guardStore.snapshotStats()
        XCTAssertEqual(guardStats.evictedByBytes, 1)

        // 1.5 游标环形淘汰跨越 compact 阈值（> 420 次写入，容量 300）保持严格单调与精确计数
        let compactStore = ClientDiagnosticsStore(maxEvents: 300, maxBytes: 256 * 1024, enableOSLog: false)
        for i in 1...420 {
            _ = await compactStore.recordAndWait(level: .info, category: .polling, event: "ring_\(i)")
        }
        let compactStats = await compactStore.snapshotStats()
        let compactEvents = await compactStore.snapshotEvents()
        XCTAssertEqual(compactStats.bufferedEvents, 300)
        XCTAssertEqual(compactStats.evictedByCount, 120)
        XCTAssertEqual(compactEvents.first?.seq, 121)
        XCTAssertEqual(compactEvents.last?.seq, 420)
    }

    // MARK: - 2. 12 条线性正则、29 个敏感 meta 键名、hostHash 与 routeTemplate 归一化

    func testScrubber12Patterns29SensitiveKeysHostHashAndRouteTemplate() async throws {
        // 2.1 hostHash 契约："h_" + sha256(canonicalOrigin).prefix(12)
        let origin = "https://HOME.tailnet.ts.net:8443/"
        let canonical = DiagnosticScrubber.canonicalOriginString(origin)
        XCTAssertEqual(canonical, "https://home.tailnet.ts.net:8443")
        let expectedDigest = SHA256.hash(data: Data(canonical.utf8)).map { String(format: "%02x", $0) }.joined()
        let expectedHash = "h_" + String(expectedDigest.prefix(12))
        let actualHash = DiagnosticScrubber.hostHash(for: origin)
        XCTAssertEqual(actualHash, expectedHash)
        XCTAssertTrue(DiagnosticScrubber.isValidHostHash(actualHash))

        // 2.2 验证全部 12 条正则脱敏与控制字符 / \u{00B7} 擦除
        let jwtSample = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.signature12345678"
        let blobSample = String(repeating: "A", count: 52) + "=="
        let rawSamples: [(input: String, expectedTag: String, forbidden: String)] = [
            ("tok=aptr_abcdef1234567890", "[REDACTED_TOKEN]", "aptr_abcdef"),
            ("Authorization: Bearer secret_bearer_token_9876", "[REDACTED_AUTH]", "secret_bearer_token"),
            ("Basic dXNlcjpwYXNzd29yZA==", "[REDACTED_AUTH]", "dXNlcjpwYXNzd29yZA"),
            ("jwt=\(jwtSample)", "[REDACTED_JWT]", "eyJhbGciOiJIUzI1NiJ9"),
            ("Set-Cookie: __Host-apt_remote_sid=sid_secret_9999; HttpOnly", "[REDACTED_COOKIE]", "sid_secret_9999"),
            ("x-apt-remote-csrf=csrf_val_1234", "[REDACTED_COOKIE]", "csrf_val_1234"),
            ("/_r/pair?pairToken=ptok_999&shortCode=12345678&workspaceKey=/repo", "[REDACTED]", "ptok_999"),
            ("openai=sk-proj1234567890abcdef1234 gh=ghp_1234567890abcdef1234", "[REDACTED_SECRET]", "sk-proj1234567890"),
            ("pem=-----BEGIN RSA PRIVATE KEY-----", "[REDACTED_KEY]", "RSA PRIVATE KEY"),
            ("mail=dev.user+test@example.com", "[REDACTED_EMAIL]", "dev.user+test@example.com"),
            (#"win=C:\Users\Alice\repo mac=/Users/alice/apt ios=/private/var/mobile/Containers/Data/Application/123"#, "[REDACTED_PATH]", "Alice"),
            ("url=https://secret.tailnet.ts.net:8443/path", "[REDACTED_URL]", "secret.tailnet.ts.net"),
            ("blob=\(blobSample)", "[REDACTED_BLOB]", String(repeating: "A", count: 20)),
        ]
        for sample in rawSamples {
            let res = DiagnosticScrubber.scrubText(sample.input)
            XCTAssertTrue(res.text.contains(sample.expectedTag), "Expected \(sample.expectedTag) in \(res.text)")
            XCTAssertFalse(res.text.contains(sample.forbidden), "Forbidden fragment leaked in \(res.text)")
            XCTAssertGreaterThan(res.scrubbedCount, 0)
        }

        // 第 12 条：ANSI 转义、控制字符转空格、\u{00B7} 转 -；超大文本先预截断扫描窗再脱敏
        let dirtyRule12 = "\u{001B}[31merr\u{001B}[0m\tline\nnext\u{00B7}end"
        let cleanRule12 = DiagnosticScrubber.scrubText(dirtyRule12)
        XCTAssertEqual(cleanRule12.text, "err line next-end")
        XCTAssertGreaterThan(cleanRule12.scrubbedCount, 0)

        let hugeText = "aptr_secret_head_123456 " + String(repeating: "x", count: 4000)
        let hugeScrubbed = DiagnosticScrubber.scrubText(hugeText, maxLength: 128)
        XCTAssertTrue(hugeScrubbed.truncated)
        XCTAssertTrue(hugeScrubbed.text.contains("[REDACTED_TOKEN]"))
        XCTAssertFalse(hugeScrubbed.text.contains("aptr_secret_head"))
        XCTAssertLessThanOrEqual(hugeScrubbed.text.count, 128)

        let hugeNoMax = DiagnosticScrubber.scrubText(hugeText, maxLength: nil)
        XCTAssertTrue(hugeNoMax.truncated)
        XCTAssertLessThanOrEqual(hugeNoMax.text.count, DiagnosticScrubber.maxRegexScanLength)

        // 非 ASCII 多字节超长串 O(1) 预截断与 1024 边界精确性
        let exact1024 = String(repeating: "测", count: DiagnosticScrubber.maxRegexScanLength)
        let exact1024Res = DiagnosticScrubber.scrubText(exact1024, maxLength: nil)
        XCTAssertFalse(exact1024Res.truncated)
        XCTAssertEqual(exact1024Res.text.count, DiagnosticScrubber.maxRegexScanLength)

        let nonAsciiHuge = "aptr_token_head_123456 " + String(repeating: "测🙂", count: 2500)
        let nonAsciiNoMax = DiagnosticScrubber.scrubText(nonAsciiHuge, maxLength: nil)
        XCTAssertTrue(nonAsciiNoMax.truncated)
        XCTAssertTrue(nonAsciiNoMax.text.contains("[REDACTED_TOKEN]"))
        XCTAssertFalse(nonAsciiNoMax.text.contains("aptr_token_head"))
        XCTAssertLessThanOrEqual(nonAsciiNoMax.text.count, DiagnosticScrubber.maxRegexScanLength)

        let nonAsciiCapped = DiagnosticScrubber.scrubText(nonAsciiHuge, maxLength: 128)
        XCTAssertTrue(nonAsciiCapped.truncated)
        XCTAssertLessThanOrEqual(nonAsciiCapped.text.count, 128)

        // 2.3 验证全部 29 个敏感 meta 键名黑名单（大小写不敏感）+ 8 键上限 + 非有限 Double 丢弃 + 128 字符截断
        XCTAssertEqual(DiagnosticScrubber.sensitiveMetaKeys.count, 29)
        var pollutedMeta: [String: DiagnosticMetaValue] = [:]
        for key in DiagnosticScrubber.sensitiveMetaKeys {
            pollutedMeta[key.uppercased()] = .string("should_be_dropped_\(key)")
        }
        pollutedMeta["api_key"] = .string("sk-12345678901234567890")
        pollutedMeta["bad$key"] = .string("invalid_key_chars")
        pollutedMeta["nanMetric"] = .double(.nan)
        pollutedMeta["infMetric"] = .double(.infinity)
        for idx in 1...10 {
            pollutedMeta["k\(String(format: "%02d", idx))"] = .string(String(repeating: "item ", count: 40))
        }

        let store = ClientDiagnosticsStore(enableOSLog: false)
        let saved = await store.recordAndWait(
            level: .info,
            category: .chat,
            event: "meta_scrub_check",
            meta: pollutedMeta
        )
        let ev = try XCTUnwrap(saved)
        let sanitizedMeta = try XCTUnwrap(ev.meta)
        XCTAssertEqual(sanitizedMeta.count, 8)
        for key in DiagnosticScrubber.sensitiveMetaKeys {
            XCTAssertNil(sanitizedMeta[key.uppercased()])
            XCTAssertNil(sanitizedMeta[key])
        }
        XCTAssertNil(sanitizedMeta["api_key"])
        XCTAssertNil(sanitizedMeta["bad$key"])
        XCTAssertNil(sanitizedMeta["nanMetric"])
        XCTAssertNil(sanitizedMeta["infMetric"])
        if case .string(let v)? = sanitizedMeta["k01"] {
            XCTAssertLessThanOrEqual(v.count, 128)
        } else {
            XCTFail("Expected truncated string for k01")
        }
        let scrubStats = await store.snapshotStats()
        XCTAssertGreaterThanOrEqual(scrubStats.clientScrubbedCount, 29)

        // 2.4 routeTemplate 归一化
        let route1 = DiagnosticScrubber.normalizeRouteTemplate(
            "https://home.ts.net/_r/api/v1/threads/thr-1101/tasks/tsk-090/decisions/dec-428/hosts/550e8400-e29b-41d4-a716-446655440000/blob/abcdef0123456789?scopeKey=/secret#frag"
        )
        XCTAssertTrue(route1.hasPrefix("/"))
        XCTAssertFalse(route1.contains("?"))
        XCTAssertFalse(route1.contains("#"))
        XCTAssertFalse(route1.contains("thr-1101"))
        XCTAssertFalse(route1.contains("tsk-090"))
        XCTAssertFalse(route1.contains("dec-428"))
        XCTAssertFalse(route1.contains("550e8400"))
        XCTAssertFalse(route1.contains("abcdef0123456789"))
        XCTAssertLessThanOrEqual(route1.count, 96)
        XCTAssertEqual(
            route1,
            "/_r/api/v1/threads/:id/tasks/:id/decisions/:id/hosts/:id/blob/:id"
        )

        // 2.5 协议相对路径 //authority/path 必须剥离 authority，绝不保留域名/端口
        let protoRelativeRoute = DiagnosticScrubber.normalizeRouteTemplate(
            "//evil.example.com:8443/_r/api/v1/threads/thr-1101?token=secret123#frag"
        )
        XCTAssertEqual(protoRelativeRoute, "/_r/api/v1/threads/:id")
        XCTAssertFalse(protoRelativeRoute.contains("evil.example.com"))
        XCTAssertEqual(DiagnosticScrubber.normalizeRouteTemplate("//evil.example.com"), "/")
    }

    // MARK: - 3. DiagnosticClientInfo 隐私合规 & 双端契约 JSON 编解码一致性

    @MainActor
    func testClientInfoNeverContainsDeviceNameAndPayloadMatchesFrozenContract() throws {
        let personalDeviceName = UIDevice.current.name
        let info = DiagnosticClientInfo.current()
        XCTAssertEqual(info.platform, "ios")
        XCTAssertTrue(["Simulator", "iPhone", "iPad", "iPod", "iOS"].contains(info.deviceModelFamily))
        if !personalDeviceName.isEmpty
            && personalDeviceName != "iPhone"
            && personalDeviceName != "iPad"
            && personalDeviceName != "Simulator" {
            XCTAssertNotEqual(info.deviceModelFamily, personalDeviceName)
        }

        // 真实后端 201 Created 响应样例解码（含 ##"..."## 双井号语法）
        let serverReportId = "diag_20261215T001022Z_a1b2c3d4e5f6"
        let responseJSON = ##"""
        {
          "ok": true,
          "reportId": "\##(serverReportId)",
          "receivedAt": "2026-12-15T00:10:22.123Z",
          "schemaVersion": 1,
          "storedEvents": 142,
          "storedBytes": 28416,
          "scrubbedCount": 2,
          "truncatedCount": 1,
          "droppedUnknownFields": 0,
          "droppedEvents": 0,
          "rotatedFiles": 0,
          "fileName": "\##(serverReportId).json"
        }
        """##
        let decodedResp = try JSONDecoder().decode(
            ClientDiagnosticsUploadResponse.self,
            from: Data(responseJSON.utf8)
        )
        XCTAssertTrue(decodedResp.ok)
        XCTAssertEqual(decodedResp.reportId, serverReportId)
        XCTAssertEqual(decodedResp.schemaVersion, 1)
        XCTAssertEqual(decodedResp.storedEvents, 142)
        XCTAssertEqual(decodedResp.storedBytes, 28416)
        XCTAssertEqual(decodedResp.scrubbedCount, 2)
        XCTAssertEqual(decodedResp.truncatedCount, 1)
        XCTAssertEqual(decodedResp.fileName, "\(serverReportId).json")
    }

    // MARK: - 4. 超 192 KB 自动尾部裁剪（含均匀载荷、偏态大小事件、空数组与单条超大边界）

    func testEncodeBoundedPayloadAutoTrimsOldestEventsUnder192KB() async throws {
        // 4.1 均匀大容量载荷（使用 512 KB / 600 条容量以确保原始载荷确切 > 192 KB）
        let store = ClientDiagnosticsStore(maxEvents: 600, maxBytes: 512 * 1024, enableOSLog: false)
        let paddingText = String(repeating: "msg ", count: 30)
        for i in 1...320 {
            _ = await store.recordAndWait(
                level: .info,
                category: .network,
                event: "bulk_event_\(i)",
                routeTemplate: "/_r/api/v1/coordinator/messages",
                method: "GET",
                httpStatus: 200,
                durationMs: 1600 + i,
                meta: [
                    "m1": .string(paddingText),
                    "m2": .string(paddingText),
                    "m3": .string(paddingText),
                    "m4": .string(paddingText),
                    "m5": .string(paddingText),
                    "m6": .string(paddingText),
                ]
            )
        }

        let rawPayload = await store.buildUploadPayload(trigger: .manual)
        let rawEncoded = try JSONEncoder().encode(rawPayload)
        XCTAssertGreaterThan(rawEncoded.count, ClientDiagnosticsStore.maxUploadBodyBytes)

        let measuredUniform = try ClientDiagnosticsStore.encodeBoundedPayloadMeasuringPasses(
            request: rawPayload,
            maxBodyBytes: ClientDiagnosticsStore.maxUploadBodyBytes
        )
        XCTAssertLessThanOrEqual(measuredUniform.encodePasses, 3)

        let (boundedPayload, boundedData) = try ClientDiagnosticsStore.encodeBoundedPayload(
            request: rawPayload,
            maxBodyBytes: ClientDiagnosticsStore.maxUploadBodyBytes
        )
        let trimmedCount = rawPayload.events.count - boundedPayload.events.count
        XCTAssertGreaterThan(trimmedCount, 0)
        XCTAssertLessThanOrEqual(boundedData.count, ClientDiagnosticsStore.maxUploadBodyBytes)
        XCTAssertGreaterThan(boundedPayload.events.count, 50)
        XCTAssertEqual(boundedPayload.events.last?.seq, 320)
        XCTAssertEqual(boundedPayload.events.first?.seq, trimmedCount + 1)
        XCTAssertEqual(boundedPayload.ringStats?.bufferedEvents, boundedPayload.events.count)
        XCTAssertEqual(boundedPayload.ringStats?.evictedByBytes, trimmedCount)

        // 4.2 偏态大小事件（前小后大 + 含特殊字符）在 <= 3 次编码内严格收敛到 <= 192 KB 并保留最新尾部
        let skewedStore = ClientDiagnosticsStore(maxEvents: 600, maxBytes: 512 * 1024, enableOSLog: false)
        for i in 1...180 {
            _ = await skewedStore.recordAndWait(level: .debug, category: .polling, event: "tiny_\(i)")
        }
        let escapedPad = String(repeating: "\"\\", count: 60)
        for i in 181...380 {
            _ = await skewedStore.recordAndWait(
                level: .warn,
                category: .chat,
                event: "heavy_\(i)",
                meta: [
                    "a": .string(escapedPad),
                    "b": .string(escapedPad),
                    "c": .string(escapedPad),
                    "d": .string(escapedPad),
                    "e": .string(escapedPad),
                    "f": .string(escapedPad),
                ]
            )
        }
        let skewedRaw = await skewedStore.buildUploadPayload(trigger: .manual)
        let skewedRawEncoded = try JSONEncoder().encode(skewedRaw)
        XCTAssertGreaterThan(skewedRawEncoded.count, ClientDiagnosticsStore.maxUploadBodyBytes)

        let measuredSkewed = try ClientDiagnosticsStore.encodeBoundedPayloadMeasuringPasses(
            request: skewedRaw,
            maxBodyBytes: ClientDiagnosticsStore.maxUploadBodyBytes
        )
        XCTAssertLessThanOrEqual(measuredSkewed.encodePasses, 3)
        XCTAssertLessThanOrEqual(measuredSkewed.data.count, ClientDiagnosticsStore.maxUploadBodyBytes)
        XCTAssertGreaterThan(skewedRaw.events.count - measuredSkewed.payload.events.count, 0)
        XCTAssertEqual(measuredSkewed.payload.events.last?.seq, 380)

        // 4.2b 跨区段偏态反例：默认 300 条 / 128 KB 环缓容量内（前 180 条无转义小事件 + 后 120 条高密度 "/\/ 重负载事件）
        let defaultRingSkewedStore = ClientDiagnosticsStore(enableOSLog: false)
        for i in 1...180 {
            _ = await defaultRingSkewedStore.recordAndWait(
                level: .info,
                category: .polling,
                event: "small_unencoded_\(i)"
            )
        }
        let denseEscapedChunk = String(repeating: "\"\\/", count: 40) // 120 chars, 240 bytes in JSON
        for i in 181...300 {
            _ = await defaultRingSkewedStore.recordAndWait(
                level: .warn,
                category: .chat,
                event: "dense_escaped_\(i)",
                routeTemplate: "/_r/api/v1/threads/thr-\(i)",
                meta: [
                    "k1": .string(denseEscapedChunk),
                    "k2": .string(denseEscapedChunk),
                    "k3": .string(denseEscapedChunk),
                ]
            )
        }
        let defaultRingStats = await defaultRingSkewedStore.snapshotStats()
        XCTAssertLessThanOrEqual(defaultRingStats.bufferedBytes, ClientDiagnosticsStore.defaultMaxBytes)
        XCTAssertLessThanOrEqual(defaultRingStats.bufferedEvents, 300)

        let defaultRingPayload = await defaultRingSkewedStore.buildUploadPayload(trigger: .manual)
        let measuredDefaultRing = try ClientDiagnosticsStore.encodeBoundedPayloadMeasuringPasses(
            request: defaultRingPayload,
            maxBodyBytes: ClientDiagnosticsStore.maxUploadBodyBytes
        )
        XCTAssertLessThanOrEqual(measuredDefaultRing.encodePasses, 3)
        XCTAssertLessThanOrEqual(measuredDefaultRing.data.count, ClientDiagnosticsStore.maxUploadBodyBytes)

        let measuredTightDefaultRing = try ClientDiagnosticsStore.encodeBoundedPayloadMeasuringPasses(
            request: defaultRingPayload,
            maxBodyBytes: 64 * 1024
        )
        XCTAssertLessThanOrEqual(measuredTightDefaultRing.encodePasses, 3)
        XCTAssertLessThanOrEqual(measuredTightDefaultRing.data.count, 64 * 1024)
        XCTAssertEqual(measuredTightDefaultRing.payload.events.last?.seq, 300)

        // 同步构造 300 条全量跨区段反例（180 无转义小事件 + 120 高密度 "/\/ 8 键满载事件，原始体积 > 192 KB）验证严格 <= 3 次收敛
        let maxDenseValue = String(repeating: "\"\\/", count: 42) // 126 chars -> 252 bytes in JSON
        var syntheticCrossEvents: [DiagnosticEvent] = []
        syntheticCrossEvents.reserveCapacity(300)
        for i in 1...180 {
            syntheticCrossEvents.append(
                DiagnosticEvent(
                    seq: i,
                    ts: "2026-12-15T00:00:00Z",
                    level: .info,
                    category: .polling,
                    event: "tiny_\(i)"
                )
            )
        }
        for i in 181...300 {
            syntheticCrossEvents.append(
                DiagnosticEvent(
                    seq: i,
                    ts: "2026-12-15T00:00:00Z",
                    level: .warn,
                    category: .chat,
                    event: "heavy_escaped_\(i)",
                    routeTemplate: "/_r/api/v1/coordinator/messages",
                    meta: [
                        "a": .string(maxDenseValue),
                        "b": .string(maxDenseValue),
                        "c": .string(maxDenseValue),
                        "d": .string(maxDenseValue),
                        "e": .string(maxDenseValue),
                        "f": .string(maxDenseValue),
                        "g": .string(maxDenseValue),
                        "h": .string(maxDenseValue),
                    ]
                )
            )
        }
        let syntheticCrossPayload = ClientDiagnosticsUploadPayload(
            generatedAt: "2026-12-15T00:00:00Z",
            trigger: .manual,
            client: DiagnosticClientInfo.current(),
            ringStats: DiagnosticRingStats(
                capacityEvents: 300,
                capacityBytes: 128 * 1024,
                bufferedEvents: 300,
                bufferedBytes: 128 * 1024,
                totalRecorded: 300,
                evictedByCount: 0,
                evictedByBytes: 0,
                clientScrubbedCount: 0
            ),
            events: syntheticCrossEvents
        )
        let syntheticRawData = try JSONEncoder().encode(syntheticCrossPayload)
        XCTAssertGreaterThan(syntheticRawData.count, ClientDiagnosticsStore.maxUploadBodyBytes)

        let measuredCross = try ClientDiagnosticsStore.encodeBoundedPayloadMeasuringPasses(
            request: syntheticCrossPayload,
            maxBodyBytes: ClientDiagnosticsStore.maxUploadBodyBytes
        )
        XCTAssertLessThanOrEqual(measuredCross.encodePasses, 3)
        XCTAssertLessThanOrEqual(measuredCross.data.count, ClientDiagnosticsStore.maxUploadBodyBytes)
        XCTAssertEqual(measuredCross.payload.events.last?.seq, 300)

        // 4.3 空数组边界
        let emptyPayload = ClientDiagnosticsUploadPayload(
            generatedAt: "2026-12-15T00:00:00Z",
            trigger: .manual,
            client: DiagnosticClientInfo.current(),
            ringStats: DiagnosticRingStats(
                capacityEvents: 300,
                capacityBytes: 128 * 1024,
                bufferedEvents: 0,
                bufferedBytes: 0,
                totalRecorded: 0,
                evictedByCount: 0,
                evictedByBytes: 0,
                clientScrubbedCount: 0
            ),
            events: []
        )
        let (emptyRes, emptyData) = try ClientDiagnosticsStore.encodeBoundedPayload(
            request: emptyPayload,
            maxBodyBytes: ClientDiagnosticsStore.maxUploadBodyBytes
        )
        XCTAssertTrue(emptyRes.events.isEmpty)
        XCTAssertLessThanOrEqual(emptyData.count, ClientDiagnosticsStore.maxUploadBodyBytes)

        // 4.4 单条超大事件边界：若单条事件加信封即超过预算，安全收敛为空数组不越界
        let oversizedSingleEvent = DiagnosticEvent(
            seq: 1,
            ts: "2026-12-15T00:00:00Z",
            level: .error,
            category: .network,
            event: "oversized_single",
            meta: [
                "m1": .string(String(repeating: "x", count: 128)),
                "m2": .string(String(repeating: "y", count: 128)),
                "m3": .string(String(repeating: "z", count: 128)),
                "m4": .string(String(repeating: "w", count: 128)),
            ]
        )
        let tightPayload = ClientDiagnosticsUploadPayload(
            generatedAt: "2026-12-15T00:00:00Z",
            trigger: .manual,
            client: DiagnosticClientInfo.current(),
            ringStats: DiagnosticRingStats(
                capacityEvents: 300,
                capacityBytes: 128 * 1024,
                bufferedEvents: 1,
                bufferedBytes: 700,
                totalRecorded: 1,
                evictedByCount: 0,
                evictedByBytes: 0,
                clientScrubbedCount: 0
            ),
            events: [oversizedSingleEvent]
        )
        let (tightBounded, tightData) = try ClientDiagnosticsStore.encodeBoundedPayload(
            request: tightPayload,
            maxBodyBytes: 800
        )
        XCTAssertTrue(tightBounded.events.isEmpty)
        XCTAssertEqual(tightBounded.ringStats?.bufferedEvents, 0)
        XCTAssertEqual(tightBounded.ringStats?.evictedByBytes, 1)
        XCTAssertLessThanOrEqual(tightData.count, 800)
    }

    // MARK: - 5. URLProtocol 验证上传头/零 Query/201 解码及防递归/静默快请求

    func testUploadClientDiagnosticsHeadersZeroQueryNoRetryAndSilentFastPolling() async throws {
        let hostId = UUID()
        let token = "aptr_diag_upload_token_12345678901234567890"
        let vault = InMemoryTokenVault(initialTokens: [hostId: token])
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let diagStore = ClientDiagnosticsStore(enableOSLog: false)
        let client = APTRemoteClient(
            tokenVault: vault,
            session: URLSession(configuration: config),
            diagnosticsStore: diagStore
        )
        let host = HostProfile(id: hostId, name: "Home-PC", origin: "https://home.tailnet.ts.net", role: .readonly, deviceId: "dev_ro")

        // 5.1 快速 200 轮询静默不写入诊断环形缓冲
        StubURLProtocol.handlerBox.set { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data(##"{"ok":true,"hostName":"Home-PC","lsOnline":true,"apiRevision":45,"projects":[]}"##.utf8))
        }
        defer { StubURLProtocol.handlerBox.set(nil) }

        _ = try await client.fetchSummary(host: host)
        // 让出执行片确保不会异步入队
        try await Task.sleep(for: .milliseconds(40))
        let statsAfterFast200 = await diagStore.snapshotStats()
        XCTAssertEqual(statsAfterFast200.totalRecorded, 0)

        // 5.2 POST /_r/api/v1/diagnostics/client-logs 携带 Bearer + X-APT-Remote-Client: ios + 零 Query + 201 解析
        let capturedUploadReq = LockedBox<URLRequest?>(nil)
        let capturedUploadCount = LockedBox(0)
        StubURLProtocol.handlerBox.set { req in
            capturedUploadReq.set(req)
            capturedUploadCount.mutate { $0 += 1 }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 201, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            let body = ##"{"ok":true,"reportId":"diag_20261215T001022Z_deadbeef1234","receivedAt":"2026-12-15T00:10:22.000Z","schemaVersion":1,"storedEvents":1,"storedBytes":512,"scrubbedCount":0,"truncatedCount":0,"droppedUnknownFields":0,"droppedEvents":0,"rotatedFiles":0,"fileName":"diag_20261215T001022Z_deadbeef1234.json"}"##
            return (resp, Data(body.utf8))
        }

        _ = await diagStore.recordAndWait(level: .info, category: .ui, event: "manual_trigger")
        let (_, payloadData) = try await diagStore.encodeBoundedPayload(trigger: .manual)
        let uploadResp = try await client.uploadClientDiagnostics(host: host, payloadData: payloadData)
        XCTAssertTrue(uploadResp.ok)
        XCTAssertEqual(uploadResp.reportId, "diag_20261215T001022Z_deadbeef1234")
        XCTAssertEqual(capturedUploadCount.get(), 1)

        let req = try XCTUnwrap(capturedUploadReq.get())
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.path, "/_r/api/v1/diagnostics/client-logs")
        XCTAssertNil(req.url?.query)
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-APT-Remote-Client"), "ios")
        XCTAssertTrue((req.value(forHTTPHeaderField: "Content-Type") ?? "").hasPrefix("application/json"))

        // 5.3 上报失败（500）严禁自动重试且不递归写入诊断事件
        capturedUploadCount.set(0)
        StubURLProtocol.handlerBox.set { req in
            capturedUploadCount.mutate { $0 += 1 }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
            return (resp, Data(##"{"ok":false,"errorCode":"diagnostics_write_failed","error":"Disk write failed"}"##.utf8))
        }
        do {
            _ = try await client.uploadClientDiagnostics(host: host, payloadData: payloadData)
            XCTFail("Expected 500 error")
        } catch let err as APTRemoteError {
            guard case .serverError(let status, let code, _, _) = err else {
                return XCTFail("Expected .serverError, got \(err)")
            }
            XCTAssertEqual(status, 500)
            XCTAssertEqual(code, "diagnostics_write_failed")
        }
        XCTAssertEqual(capturedUploadCount.get(), 1)
        try await Task.sleep(for: .milliseconds(40))
        let statsAfterFailedUpload = await diagStore.snapshotStats()
        XCTAssertEqual(statsAfterFailedUpload.totalRecorded, 1)
    }

    // MARK: - 6. HostDiagnosticsController 降级（404）、429 不污染冷却、413 单次裁剪与离线导出/清理

    @MainActor
    func testHostDetailDiagnostics404Downgrade429Isolation413RetryAndOfflineExport() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("apt-diag-ui-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let host = HostProfile(
            id: UUID(),
            name: "Work-PC",
            origin: "https://work.tailnet.ts.net",
            role: .readonly,
            deviceId: "dev_ro_1",
            apiRevision: 44
        )
        let secretToken = "aptr_very_secret_device_token_1234567890"
        let vault = InMemoryTokenVault(initialTokens: [host.id: secretToken])
        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        cache.saveHosts([host])

        let client = MockAPTRemoteClient()
        // 模拟 LS 离线但主机在线（LS 离线仍允许上报诊断）
        client.summaryHandler = { h in
            HostSummaryResponse(hostName: h.name, lsOnline: false, apiRevision: 44, projectCount: 0, projects: [])
        }
        let diagStore = ClientDiagnosticsStore(enableOSLog: false)
        let store = MultiHostStore(
            client: client,
            tokenVault: vault,
            cacheStore: cache,
            diagnosticsStore: diagStore
        )
        store.hydrateFromSWR()
        await store.refreshAllHosts(reason: .coldStart)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .lsOffline)

        let copiedTextBox = LockedBox<String?>(nil)
        let controller = HostDiagnosticsController(
            diagnosticsStore: diagStore,
            exportBaseDirectory: tempDir,
            pasteboardWriter: { copiedTextBox.set($0) }
        )

        // 注入含敏感片段的事件，验证采集时立即脱敏
        _ = await diagStore.recordAndWait(
            level: .error,
            category: .chat,
            event: "chat_send_failed",
            routeTemplate: "/_r/api/v1/thread/send",
            errorCode: "timeout",
            hostOrigin: host.origin,
            meta: [
                "token": .string(secretToken),
                "message": .string("秘密对话正文不应保留"),
                "attempt": .int(1),
            ]
        )

        // 6.1 老宿主 404 降级：提示升级桌面插件 rev >= 45、引导离线导出，且失败事件立刻写入离线导出 .json
        client.uploadDiagnosticsHandler = { _, _ in
            throw APTRemoteError.serverError(statusCode: 404, code: "not_found", message: "Not Found", envelope: nil)
        }
        await controller.uploadDiagnostics(host: host, store: store)
        let legacy404Msg = try XCTUnwrap(controller.legacy404Message)
        XCTAssertTrue(legacy404Msg.contains("一键上报脱敏诊断日志"))
        XCTAssertTrue(legacy404Msg.contains("升级桌面端 APT 插件"))
        XCTAssertTrue(legacy404Msg.contains("rev >= 45"))
        XCTAssertFalse(legacy404Msg.contains("）（"))
        let postFailureExportURL = try XCTUnwrap(controller.exportFileURL)
        let postFailureExportText = try String(contentsOf: postFailureExportURL, encoding: .utf8)
        XCTAssertTrue(postFailureExportText.contains("diagnostics_upload_failed"))

        // 6.2 诊断 429 独立限流：仅在 Sheet 内联提示，绝不写入 MultiHostStore 宿主冷却态
        client.uploadDiagnosticsHandler = { _, _ in
            throw APTRemoteError.rateLimited(retryAfterSec: 42, message: "diagnostics_rate_limited")
        }
        await controller.uploadDiagnostics(host: host, store: store)
        let rateMsg = try XCTUnwrap(controller.rateLimitMessage)
        XCTAssertTrue(rateMsg.contains("42"))
        XCTAssertFalse(store.isHostInCooldown(host.id))
        XCTAssertEqual(store.cooldownRemainingSeconds(for: host.id), 0)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .lsOffline)
        XCTAssertNotEqual(store.snapshotsByHostId[host.id]?.status, .rateLimited)

        // 超时失败文案拼接归一化：无相邻双括号 ）（
        client.uploadDiagnosticsHandler = { _, _ in
            throw APTRemoteError.timeout(seconds: 12)
        }
        await controller.uploadDiagnostics(host: host, store: store)
        let timeoutErrMsg = try XCTUnwrap(controller.uploadErrorMessage)
        XCTAssertFalse(timeoutErrMsg.contains("）（"))
        XCTAssertTrue(timeoutErrMsg.contains("；仍可使用下方离线导出兜底"))

        // 6.3 413 payload_too_large 自动更紧预算裁剪尾部后单次重试成功
        for i in 1...80 {
            _ = await diagStore.recordAndWait(
                level: .info,
                category: .network,
                event: "filler_\(i)",
                meta: ["detail": .string(String(repeating: "log ", count: 30))]
            )
        }
        let attemptCount = LockedBox(0)
        client.uploadDiagnosticsHandler = { _, data in
            let n = attemptCount.mutate { val -> Int in
                val += 1
                return val
            }
            if n == 1 {
                throw APTRemoteError.serverError(statusCode: 413, code: "payload_too_large", message: "Too large", envelope: nil)
            }
            let decoded = try JSONDecoder().decode(ClientDiagnosticsUploadPayload.self, from: data)
            return ClientDiagnosticsUploadResponse(
                ok: true,
                reportId: "diag_20261215T002000Z_112233445566",
                receivedAt: "2026-12-15T00:20:00.000Z",
                storedEvents: decoded.events.count,
                storedBytes: data.count,
                scrubbedCount: decoded.ringStats?.clientScrubbedCount ?? 0,
                fileName: "diag_20261215T002000Z_112233445566.json"
            )
        }
        await controller.uploadDiagnostics(host: host, store: store)
        XCTAssertEqual(attemptCount.get(), 2)
        XCTAssertEqual(controller.uploadReceipt?.reportId, "diag_20261215T002000Z_112233445566")

        // 6.4 离线临时 .json 文件导出（完全脱敏）+ 复制脱敏摘要 + 清空缓冲 + 归属前缀守卫 + 后台清理
        await controller.refreshState(host: host, store: store)
        let exportedURL = try XCTUnwrap(controller.exportFileURL)
        XCTAssertTrue(FileManager.default.fileExists(atPath: exportedURL.path))
        let exportedText = try String(contentsOf: exportedURL, encoding: .utf8)
        XCTAssertFalse(exportedText.contains(secretToken))
        XCTAssertFalse(exportedText.contains("aptr_"))
        XCTAssertFalse(exportedText.contains("秘密对话正文不应保留"))
        XCTAssertFalse(exportedText.contains("work.tailnet.ts.net"))
        XCTAssertTrue(exportedText.contains(DiagnosticScrubber.hostHash(for: host.origin)))

        // 归属前缀护栏：禁止误删导出根目录之外的任意目录
        let unrelatedDir = tempDir.appendingPathComponent("unrelated-keep", isDirectory: true)
        try FileManager.default.createDirectory(at: unrelatedDir, withIntermediateDirectories: true)
        let unrelatedFile = unrelatedDir.appendingPathComponent("keep.txt", isDirectory: false)
        try Data("keep".utf8).write(to: unrelatedFile)
        ClientDiagnosticsStore.cleanupTemporaryExportFiles(fileURL: unrelatedFile, baseDirectory: tempDir)
        XCTAssertTrue(FileManager.default.fileExists(atPath: unrelatedFile.path))

        await controller.copyPlainTextSummary(host: host, store: store)
        let copiedSummary = try XCTUnwrap(copiedTextBox.get())
        XCTAssertTrue(copiedSummary.contains("APT Remote Diagnostics Summary"))
        XCTAssertFalse(copiedSummary.contains(secretToken))
        XCTAssertFalse(copiedSummary.contains("work.tailnet.ts.net"))

        await controller.clearBuffer(host: host, store: store)
        let finalStats = await diagStore.snapshotStats()
        XCTAssertEqual(finalStats.bufferedEvents, 0)
        XCTAssertEqual(controller.ringStats.bufferedEvents, 0)

        let cleanupTask = controller.cleanupExportFiles()
        await cleanupTask.value
        XCTAssertNil(controller.exportFileURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: exportedURL.path))
        let exportRoot = tempDir.appendingPathComponent(ClientDiagnosticsStore.exportSubdirectoryName, isDirectory: true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: exportRoot.path))

        // onDisappear 后迟到的 prepareExportFile 不得再生成或写入 exportFileURL
        await controller.prepareExportFile(host: host, store: store)
        XCTAssertNil(controller.exportFileURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: exportRoot.path))
    }

    // MARK: - 7. 核心链路低开销埋点（聊天 / 看板桥接 / 网络慢请求与错误状态）且零敏感正文泄漏

    @MainActor
    func testCoreLinkInstrumentationCapturesFailuresWithoutSensitiveContent() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("apt-diag-instr-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let diagStore = ClientDiagnosticsStore(enableOSLog: false)
        let host = HostProfile(id: UUID(), name: "Home", origin: "https://home.tailnet.ts.net", role: .control, deviceId: "d1")
        let client = MockAPTRemoteClient()
        let idem = IdempotencyKeyManager(storageURL: tempDir.appendingPathComponent("idem.json"))

        // 7.1 CoordinatorChatViewModel 发送成功仅记录元信息，绝不含正文
        let secretBody = "CONFIDENTIAL_CHAT_PROMPT_BODY_999"
        let coordVM = CoordinatorChatViewModel(
            host: host,
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            projectName: "APT",
            initialLsOnline: true,
            client: client,
            idempotencyManager: idem,
            diagnosticsStore: diagStore
        )
        coordVM.composerText = secretBody
        let sent = await coordVM.sendDraft()
        XCTAssertTrue(sent)

        // 7.2 ThreadChatViewModel 遇到老宿主 404 记录 thread_legacy_host_404
        client.threadMessagesHandler = { _, _, _, _ in
            throw APTRemoteError.serverError(statusCode: 404, code: "not_found", message: "Not Found", envelope: nil)
        }
        let threadVM = ThreadChatViewModel(
            host: host,
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            threadId: "thr-1101",
            titleHint: "Stream B",
            initialLsOnline: true,
            client: client,
            idempotencyManager: idem,
            diagnosticsStore: diagStore
        )
        await threadVM.loadMessages()

        // 7.3 BoardWebViewBridge 跨源拒绝与 boardReady 记录
        let bridge = BoardWebViewBridge(
            host: host,
            expectedOrigin: try XCTUnwrap(URL(string: host.origin)),
            client: client,
            diagnosticsStore: diagStore,
            projectsProvider: { [] },
            onUnauthorized: { _ in },
            onToggleConversation: { _, _ in },
            onAuxFileCopied: { _ in },
            onOpenExternalURL: { _ in },
            onBoardReady: {}
        )
        let (_, rejectedErr) = await bridge.handleRawMessage(
            body: ["type": "fetch"],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "evil.example.com",
            framePort: 443
        )
        XCTAssertEqual(rejectedErr, "forbidden_bridge_origin_or_subframe")

        let (_, readyErr) = await bridge.handleRawMessage(
            body: ["type": "boardReady"],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.tailnet.ts.net",
            framePort: 443
        )
        XCTAssertNil(readyErr)

        // 等待 .utility 任务异步入队完成
        try await Task.sleep(for: .milliseconds(120))
        let events = await diagStore.snapshotEvents()
        let eventNames = Set(events.map(\.event))
        XCTAssertTrue(eventNames.contains("coordinator_send_ok"))
        XCTAssertTrue(eventNames.contains("thread_legacy_host_404"))
        XCTAssertTrue(eventNames.contains("bridge_origin_rejected"))
        XCTAssertTrue(eventNames.contains("bridge_board_ready"))

        let encodedAll = try JSONEncoder().encode(events)
        let encodedText = String(data: encodedAll, encoding: .utf8) ?? ""
        XCTAssertFalse(encodedText.contains(secretBody))
        XCTAssertFalse(encodedText.contains("evil.example.com"))
        XCTAssertFalse(encodedText.contains("home.tailnet.ts.net"))

        // 7.4 BoardWebViewBridge.handleFetch -> APTRemoteClient.proxyRawRequest 单层记录：
        // 正常 <1500ms 200 零埋点，500 错误仅记 1 条（不双倍刷爆缓冲）
        let bridgeStore = ClientDiagnosticsStore(enableOSLog: false)
        let hostId = host.id
        let vault = InMemoryTokenVault(initialTokens: [hostId: "aptr_bridge_test_token_1234567890123456"])
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [StubURLProtocol.self]
        let realClient = APTRemoteClient(
            tokenVault: vault,
            session: URLSession(configuration: cfg),
            diagnosticsStore: bridgeStore
        )
        let liveBridge = BoardWebViewBridge(
            host: host,
            expectedOrigin: try XCTUnwrap(URL(string: host.origin)),
            client: realClient,
            diagnosticsStore: bridgeStore,
            projectsProvider: { [] },
            onUnauthorized: { _ in },
            onToggleConversation: { _, _ in },
            onAuxFileCopied: { _ in },
            onOpenExternalURL: { _ in },
            onBoardReady: {}
        )
        StubURLProtocol.handlerBox.set { req in
            let status = req.url?.path.contains("fail") == true ? 500 : 200
            let resp = HTTPURLResponse(url: req.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            return (resp, Data(##"{"ok":true}"##.utf8))
        }
        defer { StubURLProtocol.handlerBox.set(nil) }

        let _ = await liveBridge.handleRawMessage(
            body: ["type": "fetch", "payload": ["url": "/api/state", "method": "GET"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.tailnet.ts.net",
            framePort: 443
        )
        try await Task.sleep(for: .milliseconds(50))
        let statsAfterOkProxy = await bridgeStore.snapshotStats()
        XCTAssertEqual(statsAfterOkProxy.totalRecorded, 0)

        let _ = await liveBridge.handleRawMessage(
            body: ["type": "fetch", "payload": ["url": "/api/fail", "method": "GET"]],
            isMainFrame: true,
            frameScheme: "https",
            frameHost: "home.tailnet.ts.net",
            framePort: 443
        )
        try await Task.sleep(for: .milliseconds(60))
        let eventsAfterFailProxy = await bridgeStore.snapshotEvents()
        XCTAssertEqual(eventsAfterFailProxy.count, 1)
        XCTAssertEqual(eventsAfterFailProxy.first?.event, "bridge_proxy_http_error")
        XCTAssertEqual(eventsAfterFailProxy.first?.httpStatus, 500)
    }
}

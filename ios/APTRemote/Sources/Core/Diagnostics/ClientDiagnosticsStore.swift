import Foundation
import os

public actor ClientDiagnosticsStore {
    public static let defaultMaxEvents = 300
    public static let defaultMaxBytes = 128 * 1024
    public static let maxUploadBodyBytes = 192 * 1024
    public static let exportSubdirectoryName = "apt-diagnostics-exports"

    public static let shared = ClientDiagnosticsStore()

    private final class AdmissionGuard: @unchecked Sendable {
        private let lock = NSLock()
        private var inFlightCount: Int = 0
        private let maxInFlight: Int

        init(maxInFlight: Int = 128) {
            self.maxInFlight = maxInFlight
        }

        func tryEnter() -> Bool {
            lock.withLock {
                guard inFlightCount < maxInFlight else { return false }
                inFlightCount += 1
                return true
            }
        }

        func leave() {
            lock.withLock {
                inFlightCount = max(0, inFlightCount - 1)
            }
        }
    }

    private let maxEvents: Int
    private let maxBytes: Int
    private let enableOSLog: Bool
    private let admissionGuard = AdmissionGuard(maxInFlight: 128)

    private var events: [DiagnosticEvent] = []
    private var eventSizes: [Int] = []
    private var headIndex: Int = 0
    private var currentBytes: Int = 0
    private var nextSeq: Int = 1
    private var totalRecorded: Int = 0
    private var evictedByCount: Int = 0
    private var evictedByBytes: Int = 0
    private var clientScrubbedCount: Int = 0

    private var activeEventCount: Int {
        events.count - headIndex
    }

    public init(
        maxEvents: Int = ClientDiagnosticsStore.defaultMaxEvents,
        maxBytes: Int = ClientDiagnosticsStore.defaultMaxBytes,
        enableOSLog: Bool = true
    ) {
        self.maxEvents = max(1, maxEvents)
        self.maxBytes = max(1, maxBytes)
        self.enableOSLog = enableOSLog
    }

    /// 异步无阻塞记录入口：经由 .utility 优先级任务入队并配有轻量排队背压，绝不阻塞调用方或主线程。
    nonisolated public func record(
        level: DiagnosticLevel = .info,
        category: DiagnosticCategory,
        event: String,
        routeTemplate: String? = nil,
        method: String? = nil,
        httpStatus: Int? = nil,
        durationMs: Int? = nil,
        errorCode: String? = nil,
        hostHash: String? = nil,
        hostOrigin: String? = nil,
        meta: [String: DiagnosticMetaValue]? = nil,
        timestamp: Date = Date()
    ) {
        guard admissionGuard.tryEnter() else { return }
        let guardRef = admissionGuard
        Task(priority: .utility) {
            defer { guardRef.leave() }
            await self.recordAndWait(
                level: level,
                category: category,
                event: event,
                routeTemplate: routeTemplate,
                method: method,
                httpStatus: httpStatus,
                durationMs: durationMs,
                errorCode: errorCode,
                hostHash: hostHash,
                hostOrigin: hostOrigin,
                meta: meta,
                timestamp: timestamp
            )
        }
    }

    @discardableResult
    public func recordAndWait(
        level: DiagnosticLevel = .info,
        category: DiagnosticCategory,
        event: String,
        routeTemplate: String? = nil,
        method: String? = nil,
        httpStatus: Int? = nil,
        durationMs: Int? = nil,
        errorCode: String? = nil,
        hostHash: String? = nil,
        hostOrigin: String? = nil,
        meta: [String: DiagnosticMetaValue]? = nil,
        timestamp: Date = Date()
    ) -> DiagnosticEvent? {
        let assignedSeq = nextSeq
        nextSeq += 1
        totalRecorded += 1

        let (sanitized, scrubbed) = DiagnosticScrubber.sanitizeEvent(
            seq: assignedSeq,
            timestamp: timestamp,
            level: level,
            category: category,
            event: event,
            routeTemplate: routeTemplate,
            method: method,
            httpStatus: httpStatus,
            durationMs: durationMs,
            errorCode: errorCode,
            hostHash: hostHash,
            hostOrigin: hostOrigin,
            meta: meta
        )
        clientScrubbedCount += scrubbed

        let estimatedSize = Self.estimateUTF8Bytes(of: sanitized)

        // 先拦截单条超大事件，避免清空既有全部历史记录
        if estimatedSize > maxBytes {
            evictedByBytes += 1
            return nil
        }

        while activeEventCount >= maxEvents {
            popOldestEvent()
            evictedByCount += 1
        }
        while activeEventCount > 0 && (currentBytes + estimatedSize > maxBytes) {
            popOldestEvent()
            evictedByBytes += 1
        }

        events.append(sanitized)
        eventSizes.append(estimatedSize)
        currentBytes += estimatedSize

        if enableOSLog {
            mirrorToOSLog(sanitized)
        }
        return sanitized
    }

    public func snapshotStats() -> DiagnosticRingStats {
        DiagnosticRingStats(
            capacityEvents: maxEvents,
            capacityBytes: maxBytes,
            bufferedEvents: activeEventCount,
            bufferedBytes: currentBytes,
            totalRecorded: totalRecorded,
            evictedByCount: evictedByCount,
            evictedByBytes: evictedByBytes,
            clientScrubbedCount: clientScrubbedCount
        )
    }

    public func snapshotEvents() -> [DiagnosticEvent] {
        Array(events[headIndex...])
    }

    public func clear() {
        events.removeAll(keepingCapacity: false)
        eventSizes.removeAll(keepingCapacity: false)
        headIndex = 0
        currentBytes = 0
        totalRecorded = 0
        evictedByCount = 0
        evictedByBytes = 0
        clientScrubbedCount = 0
    }

    public func buildUploadPayload(
        trigger: DiagnosticTrigger = .manual,
        hostSummary: DiagnosticHostSummary? = nil,
        clientInfo: DiagnosticClientInfo = .current(),
        now: Date = Date()
    ) -> ClientDiagnosticsUploadPayload {
        ClientDiagnosticsUploadPayload(
            schemaVersion: 1,
            generatedAt: DiagnosticScrubber.formatISO8601UTC(now),
            trigger: trigger,
            client: clientInfo,
            hostSummary: hostSummary,
            ringStats: snapshotStats(),
            events: Array(events[headIndex...])
        )
    }

    public func encodeBoundedPayload(
        trigger: DiagnosticTrigger = .manual,
        hostSummary: DiagnosticHostSummary? = nil,
        clientInfo: DiagnosticClientInfo = .current(),
        maxBodyBytes: Int = ClientDiagnosticsStore.maxUploadBodyBytes,
        now: Date = Date()
    ) throws -> (payload: ClientDiagnosticsUploadPayload, data: Data) {
        let initial = buildUploadPayload(
            trigger: trigger,
            hostSummary: hostSummary,
            clientInfo: clientInfo,
            now: now
        )
        return try Self.encodeBoundedPayload(request: initial, maxBodyBytes: maxBodyBytes)
    }

    /// 编码诊断载荷并确保 JSON 体积严格不超过 maxBodyBytes：
    /// 先单遍反向累计直切尾部合法后缀，再最多一次收敛校验，将全量 JSONEncoder.encode 次数严格控制在 <= 3 次。
    public nonisolated static func encodeBoundedPayload(
        request: ClientDiagnosticsUploadPayload,
        maxBodyBytes: Int = ClientDiagnosticsStore.maxUploadBodyBytes
    ) throws -> (payload: ClientDiagnosticsUploadPayload, data: Data) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]

        let data1 = try encoder.encode(request)
        if data1.count <= maxBodyBytes || request.events.isEmpty {
            return (request, data1)
        }

        let workingEvents = request.events
        let eventRawSizes = workingEvents.map { estimateUTF8Bytes(of: $0) }
        var totalArrayCosts = 0
        for size in eventRawSizes {
            totalArrayCosts += size + 1
        }

        let estimatedEnvelope = 420
            + (request.hostSummary != nil ? 380 : 0)
            + (request.ringStats != nil ? 240 : 0)
        let safetyBuffer = min(512, max(24, maxBodyBytes / 128))
        let eventsBudget = max(0, maxBodyBytes - estimatedEnvelope - safetyBuffer)
        let estTotalEventsInData1 = max(1, data1.count - min(data1.count - 1, estimatedEnvelope))
        let globalScale = max(1.0, Double(estTotalEventsInData1) / Double(max(1, totalArrayCosts)))

        // 单遍反向累计，直接定位保留尾部最新事件的起始切片索引
        var suffixArrayBytes = 0
        var suffixRawBytes = 0
        var keepStart = workingEvents.count
        for idx in stride(from: workingEvents.count - 1, through: 0, by: -1) {
            let rawCost = eventRawSizes[idx]
            let itemCost = Int(ceil(Double(rawCost + 1) * globalScale))
            if suffixArrayBytes + itemCost <= eventsBudget {
                suffixArrayBytes += itemCost
                suffixRawBytes += rawCost
                keepStart = idx
            } else {
                break
            }
        }

        func buildTrimmedPayload(startIndex: Int, keptRawBytes: Int) -> ClientDiagnosticsUploadPayload {
            let slice = startIndex < workingEvents.count ? Array(workingEvents[startIndex...]) : []
            let updatedStats: DiagnosticRingStats?
            if let orig = request.ringStats {
                updatedStats = DiagnosticRingStats(
                    capacityEvents: orig.capacityEvents,
                    capacityBytes: orig.capacityBytes,
                    bufferedEvents: slice.count,
                    bufferedBytes: keptRawBytes,
                    totalRecorded: orig.totalRecorded,
                    evictedByCount: orig.evictedByCount,
                    evictedByBytes: orig.evictedByBytes + startIndex,
                    clientScrubbedCount: orig.clientScrubbedCount
                )
            } else {
                updatedStats = nil
            }
            return ClientDiagnosticsUploadPayload(
                schemaVersion: request.schemaVersion,
                generatedAt: request.generatedAt,
                trigger: request.trigger,
                client: request.client,
                hostSummary: request.hostSummary,
                ringStats: updatedStats,
                events: slice
            )
        }

        let payload2 = buildTrimmedPayload(startIndex: keepStart, keptRawBytes: suffixRawBytes)
        let data2 = try encoder.encode(payload2)
        if data2.count <= maxBodyBytes || payload2.events.isEmpty {
            return (payload2, data2)
        }

        // 若因转义偏差导致仍略超限，基于第 2 次真实尺寸直接前向扣除多余前缀并执行第 3 次（封顶）编码
        let excess = data2.count - maxBodyBytes
        let actualEventsBytes = max(1, data2.count - min(data2.count - 1, estimatedEnvelope))
        let estRatio = max(1.0, Double(actualEventsBytes) / Double(max(1, suffixRawBytes)))
        let dropTarget = Int(ceil(Double(excess) * 1.08)) + safetyBuffer

        var droppedScaled = 0
        var extraDrop = 0
        var finalRawBytes = suffixRawBytes
        for idx in keepStart..<workingEvents.count {
            let rawCost = eventRawSizes[idx]
            droppedScaled += Int(ceil(Double(rawCost + 1) * estRatio))
            finalRawBytes = max(0, finalRawBytes - rawCost)
            extraDrop += 1
            if droppedScaled >= dropTarget {
                break
            }
        }

        let finalStart = min(workingEvents.count, keepStart + extraDrop)
        let payload3 = buildTrimmedPayload(
            startIndex: finalStart,
            keptRawBytes: finalStart == workingEvents.count ? 0 : finalRawBytes
        )
        let data3 = try encoder.encode(payload3)
        return (payload3, data3)
    }

    public func buildPlainTextSummary(
        hostSummary: DiagnosticHostSummary? = nil,
        clientInfo: DiagnosticClientInfo = .current(),
        now: Date = Date(),
        recentLimit: Int = 25
    ) -> String {
        let stats = snapshotStats()
        var lines: [String] = []
        lines.append("APT Remote Diagnostics Summary (v1)")
        lines.append("GeneratedAt: \(DiagnosticScrubber.formatISO8601UTC(now))")
        lines.append("Client: iOS \(clientInfo.osVersion) (\(clientInfo.deviceModelFamily)) / App \(clientInfo.appVersion) (\(clientInfo.buildNumber))")

        if let hostSummary {
            lines.append(
                "Host: \(hostSummary.hostHash) scheme=\(hostSummary.originScheme) loopback=\(hostSummary.isLoopbackOrigin) role=\(hostSummary.role) status=\(hostSummary.connectionStatus) lsOnline=\(hostSummary.lsOnline) rev=\(hostSummary.apiRevision) failures=\(hostSummary.consecutiveFailures)"
            )
            if let errCode = hostSummary.lastErrorCode, !errCode.isEmpty {
                lines.append("LastErrorCode: \(errCode)")
            }
        }

        lines.append(
            "RingStats: buffered=\(stats.bufferedEvents)/\(stats.capacityEvents) (\(stats.bufferedBytes) B), totalRecorded=\(stats.totalRecorded), evicted(count=\(stats.evictedByCount), bytes=\(stats.evictedByBytes)), scrubbed=\(stats.clientScrubbedCount)"
        )

        let activeSlice = events[headIndex...]
        let recent = activeSlice.suffix(max(1, recentLimit))
        if recent.isEmpty {
            lines.append("RecentEvents: none")
        } else {
            lines.append("RecentEvents (\(recent.count)):")
            for ev in recent {
                var parts: [String] = [
                    "#\(ev.seq)",
                    ev.ts,
                    "[\(ev.level.rawValue)/\(ev.category.rawValue)]",
                    ev.event,
                ]
                if let route = ev.routeTemplate {
                    parts.append("route=\(route)")
                }
                if let status = ev.httpStatus {
                    parts.append("status=\(status)")
                }
                if let dur = ev.durationMs {
                    parts.append("dur=\(dur)ms")
                }
                if let code = ev.errorCode {
                    parts.append("code=\(code)")
                }
                lines.append(parts.joined(separator: " "))
            }
        }

        return lines.joined(separator: "\n")
    }

    public func writeTemporaryExportFile(
        hostSummary: DiagnosticHostSummary? = nil,
        clientInfo: DiagnosticClientInfo = .current(),
        baseDirectory: URL = FileManager.default.temporaryDirectory,
        now: Date = Date()
    ) throws -> URL {
        let (_, data) = try encodeBoundedPayload(
            trigger: .offlineExport,
            hostSummary: hostSummary,
            clientInfo: clientInfo,
            maxBodyBytes: Self.maxUploadBodyBytes,
            now: now
        )
        let exportRoot = baseDirectory.appendingPathComponent(Self.exportSubdirectoryName, isDirectory: true)
        let sessionDir = exportRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: sessionDir, withIntermediateDirectories: true)

        let compactStamp = DiagnosticScrubber.formatISO8601UTC(now)
            .replacingOccurrences(of: ":", with: "")
            .replacingOccurrences(of: "-", with: "")
            .replacingOccurrences(of: ".", with: "")
        let fileName = "apt-remote-diagnostics-\(String(compactStamp.prefix(16))).json"
        let fileURL = sessionDir.appendingPathComponent(fileName, isDirectory: false)
        try data.write(to: fileURL, options: [.atomic, .completeFileProtection])
        return fileURL
    }

    nonisolated public static func cleanupTemporaryExportFiles(
        fileURL: URL? = nil,
        baseDirectory: URL = FileManager.default.temporaryDirectory
    ) {
        let fm = FileManager.default
        let exportRoot = baseDirectory
            .appendingPathComponent(exportSubdirectoryName, isDirectory: true)
            .resolvingSymlinksInPath()
            .standardizedFileURL
        if let fileURL {
            let targetDir = fileURL
                .deletingLastPathComponent()
                .resolvingSymlinksInPath()
                .standardizedFileURL
            let rootPrefix = exportRoot.path.hasSuffix("/") ? exportRoot.path : exportRoot.path + "/"
            guard targetDir.path.hasPrefix(rootPrefix),
                  targetDir.lastPathComponent != exportSubdirectoryName else {
                return
            }
            try? fm.removeItem(at: targetDir)
            return
        }
        guard exportRoot.lastPathComponent == exportSubdirectoryName,
              fm.fileExists(atPath: exportRoot.path) else {
            return
        }
        try? fm.removeItem(at: exportRoot)
    }

    private func popOldestEvent() {
        guard headIndex < events.count else { return }
        let removedBytes = eventSizes[headIndex]
        headIndex += 1
        currentBytes = max(0, currentBytes - removedBytes)
        if headIndex >= 64 && headIndex * 2 >= events.count {
            events.removeFirst(headIndex)
            eventSizes.removeFirst(headIndex)
            headIndex = 0
        }
    }

    /// 零分配算术 UTF-8 字节估算（避免逐条事件构造 JSONEncoder）。
    private nonisolated static func estimateUTF8Bytes(of event: DiagnosticEvent) -> Int {
        var bytes = 60
        bytes += event.ts.utf8.count
        bytes += event.level.rawValue.utf8.count
        bytes += event.category.rawValue.utf8.count
        bytes += event.event.utf8.count
        if let route = event.routeTemplate {
            bytes += 18 + route.utf8.count
        }
        if let method = event.method {
            bytes += 11 + method.utf8.count
        }
        if event.httpStatus != nil {
            bytes += 17
        }
        if event.durationMs != nil {
            bytes += 20
        }
        if let errorCode = event.errorCode {
            bytes += 14 + errorCode.utf8.count
        }
        if let hostHash = event.hostHash {
            bytes += 13 + hostHash.utf8.count
        }
        if let meta = event.meta, !meta.isEmpty {
            bytes += 9
            for (k, v) in meta {
                bytes += 5 + k.utf8.count
                switch v {
                case .string(let s):
                    bytes += 2 + s.utf8.count
                case .int:
                    bytes += 12
                case .double:
                    bytes += 16
                case .bool(let b):
                    bytes += b ? 4 : 5
                }
            }
        }
        return bytes
    }

    private nonisolated func mirrorToOSLog(_ event: DiagnosticEvent) {
        let logger = Logger(subsystem: "dev.apt.remote", category: event.category.rawValue)
        let route = event.routeTemplate ?? "-"
        let status = event.httpStatus.map(String.init) ?? "-"
        let dur = event.durationMs.map { "\($0)ms" } ?? "-"
        let code = event.errorCode ?? "-"
        let summary = "\(event.event) route=\(route) status=\(status) dur=\(dur) code=\(code)"
        switch event.level {
        case .debug:
            logger.debug("\(summary, privacy: .public)")
        case .info:
            logger.info("\(summary, privacy: .public)")
        case .warn:
            logger.warning("\(summary, privacy: .public)")
        case .error:
            logger.error("\(summary, privacy: .public)")
        }
    }
}

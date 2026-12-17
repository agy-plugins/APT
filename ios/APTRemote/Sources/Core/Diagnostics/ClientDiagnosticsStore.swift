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
    /// Pass 2 按单条字节上界反向直切尾部后缀；若仍超限，Pass 3 严格按单条释放字节保守下界前向扣减并校验收敛。
    public nonisolated static func encodeBoundedPayload(
        request: ClientDiagnosticsUploadPayload,
        maxBodyBytes: Int = ClientDiagnosticsStore.maxUploadBodyBytes
    ) throws -> (payload: ClientDiagnosticsUploadPayload, data: Data) {
        let result = try encodeBoundedPayloadMeasuringPasses(request: request, maxBodyBytes: maxBodyBytes)
        return (result.payload, result.data)
    }

    internal nonisolated static func encodeBoundedPayloadMeasuringPasses(
        request: ClientDiagnosticsUploadPayload,
        maxBodyBytes: Int = ClientDiagnosticsStore.maxUploadBodyBytes
    ) throws -> (payload: ClientDiagnosticsUploadPayload, data: Data, encodePasses: Int) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]

        let data1 = try encoder.encode(request)
        if data1.count <= maxBodyBytes || request.events.isEmpty {
            return (request, data1, 1)
        }

        let workingEvents = request.events
        let eventBounds = workingEvents.map { estimateEventByteBounds(of: $0) }
        let envelopeUpper = estimateEnvelopeUpperBytes(for: request)
        let eventsBudget = max(0, maxBodyBytes - envelopeUpper)

        // Pass 2：严格使用单条字节上界反向累计，定位保留尾部最新事件的起始索引
        var suffixUpperBytes = 0
        var keepStart = workingEvents.count
        for idx in stride(from: workingEvents.count - 1, through: 0, by: -1) {
            let itemUpper = eventBounds[idx].upper
            if suffixUpperBytes + itemUpper <= eventsBudget {
                suffixUpperBytes += itemUpper
                keepStart = idx
            } else {
                break
            }
        }

        func buildTrimmedPayload(startIndex: Int, keptBytes: Int) -> ClientDiagnosticsUploadPayload {
            let slice = startIndex < workingEvents.count ? Array(workingEvents[startIndex...]) : []
            let updatedStats: DiagnosticRingStats?
            if let orig = request.ringStats {
                updatedStats = DiagnosticRingStats(
                    capacityEvents: orig.capacityEvents,
                    capacityBytes: orig.capacityBytes,
                    bufferedEvents: slice.count,
                    bufferedBytes: keptBytes,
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

        var currentStart = keepStart
        var currentUpperSum = suffixUpperBytes
        var currentPayload = buildTrimmedPayload(startIndex: currentStart, keptBytes: currentUpperSum)
        var currentData = try encoder.encode(currentPayload)
        var encodePasses = 2

        // Pass 3+：若仍超限，严格按单条事件释放字节保守下界前向扣减头部事件，绝不乘以 >1.0 的平均比值
        while currentData.count > maxBodyBytes && currentStart < workingEvents.count {
            let excess = currentData.count - maxBodyBytes
            var guaranteedFreed = 0
            var extraDrop = 0
            for idx in currentStart..<workingEvents.count {
                let minFreed = max(1, eventBounds[idx].lower - 1)
                guaranteedFreed += minFreed
                currentUpperSum = max(0, currentUpperSum - eventBounds[idx].upper)
                extraDrop += 1
                if guaranteedFreed >= excess {
                    break
                }
            }
            currentStart = min(workingEvents.count, currentStart + extraDrop)
            currentPayload = buildTrimmedPayload(
                startIndex: currentStart,
                keptBytes: currentStart == workingEvents.count ? 0 : currentUpperSum
            )
            currentData = try encoder.encode(currentPayload)
            encodePasses += 1
        }

        return (currentPayload, currentData, encodePasses)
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

    /// 零分配算术 UTF-8 字节估算（精确计入 JSONEncoder 转义膨胀上界，避免逐条事件构造 JSONEncoder）。
    private nonisolated static func estimateUTF8Bytes(of event: DiagnosticEvent) -> Int {
        estimateEventByteBounds(of: event).upper
    }

    private nonisolated static func estimateEventByteBounds(of event: DiagnosticEvent) -> (lower: Int, upper: Int) {
        let evBounds = estimateJSONStringContentBounds(event.event)
        let tsBounds = estimateJSONStringContentBounds(event.ts)

        var lower = 53
            + exactDecimalDigits(event.seq)
            + event.category.rawValue.utf8.count
            + event.level.rawValue.utf8.count
            + evBounds.lower
            + tsBounds.lower
        var upper = 53
            + exactDecimalDigits(event.seq)
            + event.category.rawValue.utf8.count
            + event.level.rawValue.utf8.count
            + evBounds.upper
            + tsBounds.upper

        if let route = event.routeTemplate {
            let b = estimateJSONStringContentBounds(route)
            lower += 19 + b.lower
            upper += 19 + b.upper
        }
        if let method = event.method {
            let b = estimateJSONStringContentBounds(method)
            lower += 12 + b.lower
            upper += 12 + b.upper
        }
        if let status = event.httpStatus {
            let d = exactDecimalDigits(status)
            lower += 14 + d
            upper += 14 + d
        }
        if let dur = event.durationMs {
            let d = exactDecimalDigits(dur)
            lower += 14 + d
            upper += 14 + d
        }
        if let errorCode = event.errorCode {
            let b = estimateJSONStringContentBounds(errorCode)
            lower += 15 + b.lower
            upper += 15 + b.upper
        }
        if let hostHash = event.hostHash {
            let b = estimateJSONStringContentBounds(hostHash)
            lower += 14 + b.lower
            upper += 14 + b.upper
        }
        if let meta = event.meta, !meta.isEmpty {
            let overhead = 9 + meta.count
            lower += overhead
            upper += overhead
            for (k, v) in meta {
                let kb = estimateJSONStringContentBounds(k)
                lower += 3 + kb.lower
                upper += 3 + kb.upper
                switch v {
                case .string(let s):
                    let sb = estimateJSONStringContentBounds(s)
                    lower += 2 + sb.lower
                    upper += 2 + sb.upper
                case .int(let i):
                    let d = exactDecimalDigits(i)
                    lower += d
                    upper += d
                case .double:
                    lower += 1
                    upper += 24
                case .bool(let b):
                    let len = b ? 4 : 5
                    lower += len
                    upper += len
                }
            }
        }
        return (lower, upper)
    }

    private nonisolated static func estimateEnvelopeUpperBytes(for request: ClientDiagnosticsUploadPayload) -> Int {
        var upper = 72
        upper += exactDecimalDigits(request.schemaVersion)
        upper += estimateJSONStringContentBounds(request.generatedAt).upper + 2
        upper += estimateJSONStringContentBounds(request.trigger.rawValue).upper + 2

        let c = request.client
        upper += 128
        upper += estimateJSONStringContentBounds(c.platform).upper
        upper += estimateJSONStringContentBounds(c.appVersion).upper
        upper += estimateJSONStringContentBounds(c.buildNumber).upper
        upper += estimateJSONStringContentBounds(c.osVersion).upper
        upper += estimateJSONStringContentBounds(c.deviceModelFamily).upper
        upper += estimateJSONStringContentBounds(c.locale).upper
        upper += 5
        if let bundleId = c.bundleId {
            upper += 14 + estimateJSONStringContentBounds(bundleId).upper
        }

        if let h = request.hostSummary {
            upper += 330
            upper += estimateJSONStringContentBounds(h.hostHash).upper
            upper += estimateJSONStringContentBounds(h.originScheme).upper
            upper += estimateJSONStringContentBounds(h.role).upper
            upper += estimateJSONStringContentBounds(h.connectionStatus).upper
            if let errCode = h.lastErrorCode {
                upper += 18 + estimateJSONStringContentBounds(errCode).upper
            }
        }

        if request.ringStats != nil {
            upper += 280
        }
        return upper
    }

    private nonisolated static func estimateJSONStringContentBounds(_ string: String) -> (lower: Int, upper: Int) {
        var lowerExtra = 0
        var upperExtra = 0
        var count = 0
        for byte in string.utf8 {
            count += 1
            if byte == 0x22 || byte == 0x5C || byte == 0x2F {
                lowerExtra += 1
                upperExtra += 1
            } else if byte < 0x20 {
                lowerExtra += 1
                upperExtra += 5
            } else if byte == 0x7F {
                upperExtra += 5
            }
        }
        return (count + lowerExtra, count + upperExtra)
    }

    private nonisolated static func exactDecimalDigits(_ value: Int) -> Int {
        if value == 0 { return 1 }
        var digits = value < 0 ? 1 : 0
        var n = value == Int.min ? Int.max : abs(value)
        while n > 0 {
            digits += 1
            n /= 10
        }
        return digits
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

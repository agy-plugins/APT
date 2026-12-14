import Foundation
import os

public actor ClientDiagnosticsStore {
    public static let defaultMaxEvents = 300
    public static let defaultMaxBytes = 128 * 1024
    public static let maxUploadBodyBytes = 192 * 1024
    public static let exportSubdirectoryName = "apt-diagnostics-exports"

    public static let shared = ClientDiagnosticsStore()

    private let maxEvents: Int
    private let maxBytes: Int
    private let enableOSLog: Bool

    private var events: [DiagnosticEvent] = []
    private var eventSizes: [Int] = []
    private var currentBytes: Int = 0
    private var nextSeq: Int = 1
    private var totalRecorded: Int = 0
    private var evictedByCount: Int = 0
    private var evictedByBytes: Int = 0
    private var clientScrubbedCount: Int = 0

    public init(
        maxEvents: Int = ClientDiagnosticsStore.defaultMaxEvents,
        maxBytes: Int = ClientDiagnosticsStore.defaultMaxBytes,
        enableOSLog: Bool = true
    ) {
        self.maxEvents = max(1, maxEvents)
        self.maxBytes = max(1, maxBytes)
        self.enableOSLog = enableOSLog
    }

    /// 异步无阻塞记录入口：经由 .utility 优先级任务入队，绝不阻塞调用方或主线程。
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
        Task(priority: .utility) {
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

        while events.count >= maxEvents {
            popOldestEvent()
            evictedByCount += 1
        }
        while !events.isEmpty && (currentBytes + estimatedSize > maxBytes) {
            popOldestEvent()
            evictedByBytes += 1
        }

        if estimatedSize > maxBytes {
            evictedByBytes += 1
            return nil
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
            bufferedEvents: events.count,
            bufferedBytes: currentBytes,
            totalRecorded: totalRecorded,
            evictedByCount: evictedByCount,
            evictedByBytes: evictedByBytes,
            clientScrubbedCount: clientScrubbedCount
        )
    }

    public func snapshotEvents() -> [DiagnosticEvent] {
        events
    }

    public func clear() {
        events.removeAll(keepingCapacity: false)
        eventSizes.removeAll(keepingCapacity: false)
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
            events: events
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

    /// 编码诊断载荷并确保 JSON 体积严格不超过 maxBodyBytes（超限时从最旧头部裁剪并重算 ringStats）。
    public nonisolated static func encodeBoundedPayload(
        request: ClientDiagnosticsUploadPayload,
        maxBodyBytes: Int = ClientDiagnosticsStore.maxUploadBodyBytes
    ) throws -> (payload: ClientDiagnosticsUploadPayload, data: Data) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]

        let originalStats = request.ringStats
        var currentPayload = request
        var data = try encoder.encode(currentPayload)
        if data.count <= maxBodyBytes || currentPayload.events.isEmpty {
            return (currentPayload, data)
        }

        var workingEvents = currentPayload.events
        var eventByteSizes = workingEvents.map { estimateUTF8Bytes(of: $0) }
        var totalTrimmed = 0

        while data.count > maxBodyBytes && !workingEvents.isEmpty {
            let excess = data.count - maxBodyBytes
            let estimatedToDrop: Int
            if workingEvents.count > 4 {
                let avgBytes = max(1, data.count / workingEvents.count)
                estimatedToDrop = min(workingEvents.count, max(1, excess / avgBytes))
            } else {
                estimatedToDrop = 1
            }

            workingEvents.removeFirst(estimatedToDrop)
            eventByteSizes.removeFirst(estimatedToDrop)
            totalTrimmed += estimatedToDrop

            let remainingBytes = eventByteSizes.reduce(0, +)
            let updatedStats: DiagnosticRingStats?
            if let orig = originalStats {
                updatedStats = DiagnosticRingStats(
                    capacityEvents: orig.capacityEvents,
                    capacityBytes: orig.capacityBytes,
                    bufferedEvents: workingEvents.count,
                    bufferedBytes: remainingBytes,
                    totalRecorded: orig.totalRecorded,
                    evictedByCount: orig.evictedByCount,
                    evictedByBytes: orig.evictedByBytes + totalTrimmed,
                    clientScrubbedCount: orig.clientScrubbedCount
                )
            } else {
                updatedStats = nil
            }

            currentPayload = ClientDiagnosticsUploadPayload(
                schemaVersion: currentPayload.schemaVersion,
                generatedAt: currentPayload.generatedAt,
                trigger: currentPayload.trigger,
                client: currentPayload.client,
                hostSummary: currentPayload.hostSummary,
                ringStats: updatedStats,
                events: workingEvents
            )
            data = try encoder.encode(currentPayload)
        }

        return (currentPayload, data)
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

        let recent = events.suffix(max(1, recentLimit))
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
        if let fileURL {
            let parentDir = fileURL.deletingLastPathComponent()
            try? fm.removeItem(at: parentDir)
            return
        }
        let exportRoot = baseDirectory.appendingPathComponent(exportSubdirectoryName, isDirectory: true)
        if fm.fileExists(atPath: exportRoot.path) {
            try? fm.removeItem(at: exportRoot)
        }
    }

    private func popOldestEvent() {
        guard !events.isEmpty else { return }
        events.removeFirst()
        let removedBytes = eventSizes.removeFirst()
        currentBytes = max(0, currentBytes - removedBytes)
    }

    private nonisolated static func estimateUTF8Bytes(of event: DiagnosticEvent) -> Int {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        if let encoded = try? encoder.encode(event) {
            return encoded.count
        }
        var bytes = 64
        bytes += event.ts.utf8.count
        bytes += event.event.utf8.count
        bytes += event.routeTemplate?.utf8.count ?? 0
        bytes += event.method?.utf8.count ?? 0
        bytes += event.errorCode?.utf8.count ?? 0
        bytes += event.hostHash?.utf8.count ?? 0
        if let meta = event.meta {
            for (k, v) in meta {
                bytes += k.utf8.count + v.summaryDescription.utf8.count + 8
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

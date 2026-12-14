import Darwin
import Foundation

public enum DiagnosticTrigger: String, Codable, Sendable, Equatable {
    case manual = "manual"
    case offlineExport = "offline_export"
}

public enum DiagnosticLevel: String, Codable, Sendable, Equatable {
    case debug
    case info
    case warn
    case error
}

public enum DiagnosticCategory: String, Codable, Sendable, Equatable {
    case network
    case polling
    case auth
    case chat
    case stream
    case webview
    case lifecycle
    case ui
    case other

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self))?.lowercased() ?? "other"
        self = DiagnosticCategory(rawValue: raw) ?? .other
    }
}

public enum DiagnosticMetaValue: Codable, Sendable, Equatable {
    case string(String)
    case int(Int)
    case double(Double)
    case bool(Bool)

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let boolVal = try? container.decode(Bool.self) {
            self = .bool(boolVal)
            return
        }
        if let intVal = try? container.decode(Int.self) {
            self = .int(intVal)
            return
        }
        if let doubleVal = try? container.decode(Double.self) {
            guard doubleVal.isFinite else {
                throw DecodingError.dataCorruptedError(
                    in: container,
                    debugDescription: "Non-finite floating point number in diagnostic meta"
                )
            }
            self = .double(doubleVal)
            return
        }
        if let strVal = try? container.decode(String.self) {
            self = .string(strVal)
            return
        }
        throw DecodingError.dataCorruptedError(
            in: container,
            debugDescription: "Unsupported diagnostic meta value type"
        )
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s):
            try container.encode(s)
        case .int(let i):
            try container.encode(i)
        case .double(let d):
            try container.encode(d.isFinite ? d : 0)
        case .bool(let b):
            try container.encode(b)
        }
    }

    public var summaryDescription: String {
        switch self {
        case .string(let s): return s
        case .int(let i): return String(i)
        case .double(let d): return String(d)
        case .bool(let b): return b ? "true" : "false"
        }
    }
}

public struct DiagnosticClientInfo: Codable, Sendable, Equatable {
    public let platform: String
    public let appVersion: String
    public let buildNumber: String
    public let osVersion: String
    public let deviceModelFamily: String
    public let locale: String
    public let isDebug: Bool
    public let bundleId: String?

    public init(
        platform: String = "ios",
        appVersion: String,
        buildNumber: String,
        osVersion: String,
        deviceModelFamily: String,
        locale: String,
        isDebug: Bool,
        bundleId: String? = nil
    ) {
        self.platform = platform
        self.appVersion = String(appVersion.prefix(32))
        self.buildNumber = String(buildNumber.prefix(32))
        self.osVersion = String(osVersion.prefix(32))
        self.deviceModelFamily = String(deviceModelFamily.prefix(32))
        self.locale = String(locale.prefix(24))
        self.isDebug = isDebug
        self.bundleId = bundleId.map { String($0.prefix(64)) }
    }

    /// 严格仅采集粗粒度设备家族与版本号，绝不读取本机个人设备名称。
    public static func current(bundle: Bundle? = nil) -> DiagnosticClientInfo {
        let resolvedBundle = bundle ?? .main
        let info = resolvedBundle.infoDictionary
        let rawAppVer = (info?["CFBundleShortVersionString"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let appVer = (rawAppVer?.isEmpty == false) ? (rawAppVer ?? "0.1.0") : "0.1.0"

        let rawBuild = (info?["CFBundleVersion"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let buildNum = (rawBuild?.isEmpty == false) ? (rawBuild ?? "1") : "1"

        let osVerObj = ProcessInfo.processInfo.operatingSystemVersion
        let osVer = osVerObj.patchVersion > 0
            ? "\(osVerObj.majorVersion).\(osVerObj.minorVersion).\(osVerObj.patchVersion)"
            : "\(osVerObj.majorVersion).\(osVerObj.minorVersion)"

        let family = coarseDeviceModelFamily()
        let localeId = Locale.current.identifier
        let bundleId = resolvedBundle.bundleIdentifier

        #if DEBUG
        let isDebugBuild = true
        #else
        let isDebugBuild = false
        #endif

        return DiagnosticClientInfo(
            platform: "ios",
            appVersion: DiagnosticScrubber.scrubText(appVer, maxLength: 32, redactURLsAndBlobs: false).text,
            buildNumber: DiagnosticScrubber.scrubText(buildNum, maxLength: 32, redactURLsAndBlobs: false).text,
            osVersion: DiagnosticScrubber.scrubText(osVer, maxLength: 32, redactURLsAndBlobs: false).text,
            deviceModelFamily: family,
            locale: DiagnosticScrubber.scrubText(localeId, maxLength: 24, redactURLsAndBlobs: false).text,
            isDebug: isDebugBuild,
            bundleId: bundleId.map { DiagnosticScrubber.scrubText($0, maxLength: 64, redactURLsAndBlobs: false).text }
        )
    }

    private static func coarseDeviceModelFamily() -> String {
        #if targetEnvironment(simulator)
        return "Simulator"
        #else
        var sysinfo = utsname()
        uname(&sysinfo)
        let machine = withUnsafeBytes(of: sysinfo.machine) { rawBuffer -> String in
            let bytes = rawBuffer.prefix { $0 != 0 }
            return String(decoding: bytes, as: UTF8.self)
        }
        if machine.hasPrefix("iPad") { return "iPad" }
        if machine.hasPrefix("iPhone") { return "iPhone" }
        if machine.hasPrefix("iPod") { return "iPod" }
        return "iOS"
        #endif
    }
}

public struct DiagnosticHostSummary: Codable, Sendable, Equatable {
    public let hostHash: String
    public let originScheme: String
    public let isLoopbackOrigin: Bool
    public let role: String
    public let connectionStatus: String
    public let lsOnline: Bool
    public let apiRevision: Int
    public let consecutiveFailures: Int
    public let inCooldown: Bool
    public let inUnreachableBackoff: Bool
    public let lastLatencyMs: Int?
    public let lastErrorCode: String?
    public let projectCount: Int
    public let activeThreadCount: Int

    public init(
        hostHash: String,
        originScheme: String,
        isLoopbackOrigin: Bool,
        role: String,
        connectionStatus: String,
        lsOnline: Bool,
        apiRevision: Int,
        consecutiveFailures: Int,
        inCooldown: Bool,
        inUnreachableBackoff: Bool,
        lastLatencyMs: Int? = nil,
        lastErrorCode: String? = nil,
        projectCount: Int = 0,
        activeThreadCount: Int = 0
    ) {
        self.hostHash = hostHash
        self.originScheme = originScheme
        self.isLoopbackOrigin = isLoopbackOrigin
        self.role = role
        self.connectionStatus = connectionStatus
        self.lsOnline = lsOnline
        self.apiRevision = apiRevision
        self.consecutiveFailures = max(0, consecutiveFailures)
        self.inCooldown = inCooldown
        self.inUnreachableBackoff = inUnreachableBackoff
        self.lastLatencyMs = lastLatencyMs
        self.lastErrorCode = DiagnosticScrubber.normalizeErrorCode(lastErrorCode).value
        self.projectCount = max(0, projectCount)
        self.activeThreadCount = max(0, activeThreadCount)
    }
}

public struct DiagnosticRingStats: Codable, Sendable, Equatable {
    public let capacityEvents: Int
    public let capacityBytes: Int
    public let bufferedEvents: Int
    public let bufferedBytes: Int
    public let totalRecorded: Int
    public let evictedByCount: Int
    public let evictedByBytes: Int
    public let clientScrubbedCount: Int

    public init(
        capacityEvents: Int,
        capacityBytes: Int,
        bufferedEvents: Int,
        bufferedBytes: Int,
        totalRecorded: Int,
        evictedByCount: Int,
        evictedByBytes: Int,
        clientScrubbedCount: Int
    ) {
        self.capacityEvents = capacityEvents
        self.capacityBytes = capacityBytes
        self.bufferedEvents = bufferedEvents
        self.bufferedBytes = bufferedBytes
        self.totalRecorded = totalRecorded
        self.evictedByCount = evictedByCount
        self.evictedByBytes = evictedByBytes
        self.clientScrubbedCount = clientScrubbedCount
    }
}

public struct DiagnosticEvent: Codable, Sendable, Equatable {
    public let seq: Int
    public let ts: String
    public let level: DiagnosticLevel
    public let category: DiagnosticCategory
    public let event: String
    public let routeTemplate: String?
    public let method: String?
    public let httpStatus: Int?
    public let durationMs: Int?
    public let errorCode: String?
    public let hostHash: String?
    public let meta: [String: DiagnosticMetaValue]?

    public init(
        seq: Int,
        ts: String,
        level: DiagnosticLevel,
        category: DiagnosticCategory,
        event: String,
        routeTemplate: String? = nil,
        method: String? = nil,
        httpStatus: Int? = nil,
        durationMs: Int? = nil,
        errorCode: String? = nil,
        hostHash: String? = nil,
        meta: [String: DiagnosticMetaValue]? = nil
    ) {
        self.seq = seq
        self.ts = ts
        self.level = level
        self.category = category
        self.event = event
        self.routeTemplate = routeTemplate
        self.method = method
        self.httpStatus = httpStatus
        self.durationMs = durationMs
        self.errorCode = errorCode
        self.hostHash = hostHash
        self.meta = meta
    }
}

public struct ClientDiagnosticsUploadPayload: Codable, Sendable, Equatable {
    public let schemaVersion: Int
    public let generatedAt: String
    public let trigger: DiagnosticTrigger
    public let client: DiagnosticClientInfo
    public let hostSummary: DiagnosticHostSummary?
    public let ringStats: DiagnosticRingStats?
    public let events: [DiagnosticEvent]

    public init(
        schemaVersion: Int = 1,
        generatedAt: String,
        trigger: DiagnosticTrigger,
        client: DiagnosticClientInfo,
        hostSummary: DiagnosticHostSummary? = nil,
        ringStats: DiagnosticRingStats? = nil,
        events: [DiagnosticEvent]
    ) {
        self.schemaVersion = schemaVersion
        self.generatedAt = String(generatedAt.prefix(40))
        self.trigger = trigger
        self.client = client
        self.hostSummary = hostSummary
        self.ringStats = ringStats
        self.events = events
    }
}

public struct ClientDiagnosticsUploadResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let reportId: String
    public let receivedAt: String
    public let schemaVersion: Int
    public let storedEvents: Int
    public let storedBytes: Int
    public let scrubbedCount: Int
    public let truncatedCount: Int
    public let droppedUnknownFields: Int
    public let droppedEvents: Int
    public let rotatedFiles: Int
    public let fileName: String

    enum CodingKeys: String, CodingKey {
        case ok, reportId, receivedAt, schemaVersion
        case storedEvents, storedBytes, scrubbedCount, truncatedCount
        case droppedUnknownFields, droppedEvents, rotatedFiles, fileName
    }

    public init(
        ok: Bool = true,
        reportId: String,
        receivedAt: String,
        schemaVersion: Int = 1,
        storedEvents: Int,
        storedBytes: Int,
        scrubbedCount: Int = 0,
        truncatedCount: Int = 0,
        droppedUnknownFields: Int = 0,
        droppedEvents: Int = 0,
        rotatedFiles: Int = 0,
        fileName: String
    ) {
        self.ok = ok
        self.reportId = reportId
        self.receivedAt = receivedAt
        self.schemaVersion = schemaVersion
        self.storedEvents = storedEvents
        self.storedBytes = storedBytes
        self.scrubbedCount = scrubbedCount
        self.truncatedCount = truncatedCount
        self.droppedUnknownFields = droppedUnknownFields
        self.droppedEvents = droppedEvents
        self.rotatedFiles = rotatedFiles
        self.fileName = fileName
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.reportId = try c.decode(String.self, forKey: .reportId)
        self.receivedAt = try c.decodeIfPresent(String.self, forKey: .receivedAt) ?? ""
        self.schemaVersion = try c.decodeIfPresent(Int.self, forKey: .schemaVersion) ?? 1
        self.storedEvents = try c.decodeIfPresent(Int.self, forKey: .storedEvents) ?? 0
        self.storedBytes = try c.decodeIfPresent(Int.self, forKey: .storedBytes) ?? 0
        self.scrubbedCount = try c.decodeIfPresent(Int.self, forKey: .scrubbedCount) ?? 0
        self.truncatedCount = try c.decodeIfPresent(Int.self, forKey: .truncatedCount) ?? 0
        self.droppedUnknownFields = try c.decodeIfPresent(Int.self, forKey: .droppedUnknownFields) ?? 0
        self.droppedEvents = try c.decodeIfPresent(Int.self, forKey: .droppedEvents) ?? 0
        self.rotatedFiles = try c.decodeIfPresent(Int.self, forKey: .rotatedFiles) ?? 0
        self.fileName = try c.decodeIfPresent(String.self, forKey: .fileName) ?? ""
    }
}

public extension APTRemoteError {
    /// 供脱敏诊断日志记录的固定短错误码（绝不包含聊天正文、明文路径或 URL）。
    var diagnosticCode: String {
        switch self {
        case .invalidOrigin:
            return "invalid_origin"
        case .invalidPairingInput:
            return "invalid_pairing_input"
        case .missingToken:
            return "missing_token"
        case .invalidTokenFormat:
            return "invalid_token_format"
        case .timeout(let seconds):
            return "timeout_\(max(1, seconds))s"
        case .transport:
            return "transport_error"
        case .decodingFailed:
            return "decoding_failed"
        case .unauthorized(let code, _):
            let clean = DiagnosticScrubber.normalizeErrorCode(code).value ?? "unauthorized"
            return clean
        case .forbiddenReadonly:
            return "forbidden_readonly"
        case .forbidden(let code, _):
            let clean = DiagnosticScrubber.normalizeErrorCode(code).value ?? "forbidden"
            return clean
        case .shortCodeLocked:
            return "short_code_locked"
        case .rateLimited:
            return "rate_limited"
        case .lsOffline:
            return "ls_offline"
        case .coordinatorWaitingForUser:
            return "coordinator_waiting_for_user"
        case .coordinatorBusy:
            return "coordinator_busy"
        case .duplicateInFlight:
            return "duplicate_in_flight"
        case .idempotencyConflict:
            return "idempotency_conflict"
        case .dossierConflict:
            return "dossier_conflict"
        case .coordinatorSendUncertain(let statusCode, _, _):
            return "coordinator_send_uncertain_\(statusCode)"
        case .serverError(let statusCode, let code, _, _):
            let clean = DiagnosticScrubber.normalizeErrorCode(code).value ?? "error"
            return String("http_\(statusCode)_\(clean)".prefix(64))
        }
    }
}

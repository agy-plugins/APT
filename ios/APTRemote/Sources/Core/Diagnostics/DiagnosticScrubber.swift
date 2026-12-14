import CryptoKit
import Foundation

public struct DiagnosticScrubResult: Sendable, Equatable {
    public let text: String
    public let scrubbedCount: Int
    public let truncated: Bool

    public init(text: String, scrubbedCount: Int, truncated: Bool) {
        self.text = text
        self.scrubbedCount = scrubbedCount
        self.truncated = truncated
    }
}

public enum DiagnosticScrubber {
    private struct CompiledRule: @unchecked Sendable {
        let regex: NSRegularExpression
        let replacement: String
        let freeTextOnly: Bool

        init(pattern: String, replacement: String, freeTextOnly: Bool = false) {
            self.regex = try! NSRegularExpression(pattern: pattern, options: [])
            self.replacement = replacement
            self.freeTextOnly = freeTextOnly
        }
    }

    private struct StaticRegexBox: @unchecked Sendable {
        let regex: NSRegularExpression

        init(pattern: String) {
            self.regex = try! NSRegularExpression(pattern: pattern, options: [])
        }
    }

    /// 29 个大小写不敏感敏感 meta 键名黑名单（命中整键丢弃并累加 scrubbedCount）
    public static let sensitiveMetaKeys: Set<String> = [
        "token",
        "pairtoken",
        "shortcode",
        "authorization",
        "cookie",
        "setcookie",
        "csrf",
        "csrftoken",
        "password",
        "passwd",
        "secret",
        "apikey",
        "message",
        "text",
        "prompt",
        "body",
        "content",
        "attachment",
        "dataurl",
        "base64",
        "filename",
        "filepath",
        "path",
        "uri",
        "url",
        "email",
        "origin",
        "host",
        "ip",
    ]

    public static let maxMetaKeys = 8
    public static let maxMetaKeyLength = 32
    public static let maxMetaStringLength = 128
    public static let maxRouteTemplateLength = 96
    public static let maxEventNameLength = 64
    public static let maxErrorCodeLength = 64
    public static let maxRegexScanLength = 1024

    // 双端一致的 O(n) 线性无 ReDoS 正则预编译规则集（第 1..11 条；第 12 条见 normalizeControlAndANSI）
    private static let compiledRules: [CompiledRule] = [
        // 1. aptr_ 访问令牌
        CompiledRule(
            pattern: #"\baptr_[A-Za-z0-9_-]{8,}\b"#,
            replacement: "[REDACTED_TOKEN]"
        ),
        // 2. Bearer / Basic 认证头
        CompiledRule(
            pattern: #"(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}"#,
            replacement: "[REDACTED_AUTH]"
        ),
        // 3. JWT
        CompiledRule(
            pattern: #"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b"#,
            replacement: "[REDACTED_JWT]"
        ),
        // 4. Cookie / CSRF 头或赋值
        CompiledRule(
            pattern: #"(?i)\b(?:__Host-apt_remote_sid|apt_remote_sid|set-cookie|cookie|x-apt-remote-csrf|csrf(?:_?token)?)\s*[:=]\s*[^\s;,"']{4,}"#,
            replacement: "[REDACTED_COOKIE]"
        ),
        // 5. URL 查询敏感参数值
        CompiledRule(
            pattern: #"(?i)([?&](?:token|pairToken|shortCode|key|api_?key|secret|password|passwd|auth|sid|session|csrf|code|signature|sig|uri|path|workspacePath|workspaceKey|scopeKey)=)[^&#\s"']+"#,
            replacement: "$1[REDACTED]"
        ),
        // 6. 常见第三方 API 密钥前缀
        CompiledRule(
            pattern: #"\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,})\b"#,
            replacement: "[REDACTED_SECRET]"
        ),
        // 7. 私钥块头
        CompiledRule(
            pattern: #"-----BEGIN [A-Z0-9 ]{1,32}PRIVATE KEY-----"#,
            replacement: "[REDACTED_KEY]"
        ),
        // 8. 邮箱地址
        CompiledRule(
            pattern: #"\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24}\b"#,
            replacement: "[REDACTED_EMAIL]"
        ),
        // 9. 本机用户或移动端沙盒路径
        CompiledRule(
            pattern: #"(?:[A-Za-z]:\\Users\\[^\\\s"']+|/(?:Users|home)/[^/\s"']+|/private/var/mobile/Containers/[^\s"']+)"#,
            replacement: "[REDACTED_PATH]"
        ),
        // 10. 自由文本内明文 URL
        CompiledRule(
            pattern: #"(?i)\bhttps?://[^\s"']{4,}"#,
            replacement: "[REDACTED_URL]",
            freeTextOnly: true
        ),
        // 11. 自由文本内超长 Base64 / 密文块
        CompiledRule(
            pattern: #"\b[A-Za-z0-9+/_-]{48,}(?:={1,2}(?![A-Za-z0-9+/_=-])|\b)"#,
            replacement: "[REDACTED_BLOB]",
            freeTextOnly: true
        ),
    ]

    private static let ansiCSIBox = StaticRegexBox(pattern: "\u{001B}\\[[0-9;?]*[ -/]*[@-~]")
    private static let ansiOSCBox = StaticRegexBox(pattern: "\u{001B}\\][^\u{0007}\u{001B}]*(?:\u{0007}|\u{001B}\\\\)")
    private static let metaKeyBox = StaticRegexBox(pattern: #"^[a-zA-Z0-9_.-]{1,32}$"#)
    private static let hostHashBox = StaticRegexBox(pattern: #"^h_[0-9a-f]{12}$"#)
    private static let eventNameBox = StaticRegexBox(pattern: #"^[a-z0-9_.:-]{1,64}$"#)

    private static let uuidSegmentBox = StaticRegexBox(
        pattern: #"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b"#
    )
    private static let idTokenSegmentBox = StaticRegexBox(
        pattern: #"(?i)\b(?:thr|tsk|dec)-\d+\b"#
    )
    private static let longHexSegmentBox = StaticRegexBox(
        pattern: #"(?i)\b[0-9a-f]{16,}\b"#
    )

    private static let isoFormatter = Date.ISO8601FormatStyle(
        includingFractionalSeconds: true,
        timeZone: TimeZone(secondsFromGMT: 0)!
    )

    public static func formatISO8601UTC(_ date: Date) -> String {
        String(date.formatted(isoFormatter).prefix(40))
    }

    public static func canonicalOriginString(_ rawOrigin: String) -> String {
        let trimmed = rawOrigin.trimmingCharacters(in: .whitespacesAndNewlines)
        if let url = URL(string: trimmed),
           let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
           let scheme = comps.scheme, !scheme.isEmpty,
           let host = comps.host, !host.isEmpty {
            return OriginSecurityPolicy.canonicalOriginString(url)
        }
        return trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
    }

    public static func hostHash(for canonicalOrigin: String) -> String {
        let normalized = canonicalOriginString(canonicalOrigin)
        let digest = SHA256.hash(data: Data(normalized.utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return "h_" + String(hex.prefix(12))
    }

    public static func isValidHostHash(_ value: String) -> Bool {
        let nsRange = NSRange(location: 0, length: value.utf16.count)
        return hostHashBox.regex.firstMatch(in: value, options: [], range: nsRange) != nil
    }

    public static func isValidMetaKey(_ key: String) -> Bool {
        let nsRange = NSRange(location: 0, length: key.utf16.count)
        return metaKeyBox.regex.firstMatch(in: key, options: [], range: nsRange) != nil
    }

    public static func isSensitiveMetaKey(_ key: String) -> Bool {
        let lower = key.lowercased()
        if sensitiveMetaKeys.contains(lower) {
            return true
        }
        let compact = lower.filter { $0 != "_" && $0 != "-" && $0 != "." }
        return sensitiveMetaKeys.contains(compact)
    }

    /// 第 12 条清洗：剥离 ANSI 转义、控制字符转空格、U+00B7 转 `-`
    private static func normalizeControlAndANSI(_ input: String) -> (text: String, scrubbedCount: Int) {
        var current = input
        var changes = 0

        let oscRange = NSRange(location: 0, length: current.utf16.count)
        let oscMatches = ansiOSCBox.regex.numberOfMatches(in: current, options: [], range: oscRange)
        if oscMatches > 0 {
            current = ansiOSCBox.regex.stringByReplacingMatches(
                in: current,
                options: [],
                range: oscRange,
                withTemplate: ""
            )
            changes += oscMatches
        }

        let csiRange = NSRange(location: 0, length: current.utf16.count)
        let csiMatches = ansiCSIBox.regex.numberOfMatches(in: current, options: [], range: csiRange)
        if csiMatches > 0 {
            current = ansiCSIBox.regex.stringByReplacingMatches(
                in: current,
                options: [],
                range: csiRange,
                withTemplate: ""
            )
            changes += csiMatches
        }

        var out = String()
        out.reserveCapacity(current.count)
        var didReplaceChar = false
        for scalar in current.unicodeScalars {
            if scalar.value == 0x00B7 {
                out.append("-")
                didReplaceChar = true
            } else if scalar.value < 0x20 || scalar.value == 0x7F {
                out.append(" ")
                didReplaceChar = true
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
        if didReplaceChar {
            changes += 1
        }
        return (out, changes)
    }

    public static func scrubText(
        _ raw: String,
        maxLength: Int? = nil,
        redactURLsAndBlobs: Bool = true
    ) -> DiagnosticScrubResult {
        let scanLimit = maxRegexScanLength
        let cutIndex = raw.index(raw.startIndex, offsetBy: scanLimit, limitedBy: raw.endIndex)
        let wasPreTruncated = (cutIndex != nil && cutIndex! < raw.endIndex)
        let scanInput = wasPreTruncated ? String(raw[..<cutIndex!]) : raw

        let (normalized, normCount) = normalizeControlAndANSI(scanInput)
        var current = normalized
        var totalScrubbed = normCount

        for rule in compiledRules {
            if rule.freeTextOnly && !redactURLsAndBlobs {
                continue
            }
            let nsRange = NSRange(location: 0, length: current.utf16.count)
            let matches = rule.regex.numberOfMatches(in: current, options: [], range: nsRange)
            if matches > 0 {
                current = rule.regex.stringByReplacingMatches(
                    in: current,
                    options: [],
                    range: nsRange,
                    withTemplate: rule.replacement
                )
                totalScrubbed += matches
            }
        }

        var truncated = wasPreTruncated
        if let maxLength, maxLength >= 0,
           let maxCut = current.index(current.startIndex, offsetBy: maxLength, limitedBy: current.endIndex),
           maxCut < current.endIndex {
            current = String(current[..<maxCut])
            truncated = true
        }

        return DiagnosticScrubResult(
            text: current,
            scrubbedCount: totalScrubbed,
            truncated: truncated
        )
    }

    public static func normalizeRouteTemplate(_ rawRoute: String) -> String {
        var path = rawRoute.trimmingCharacters(in: .whitespacesAndNewlines)
        if path.hasPrefix("//") {
            path = "https:" + path
        }
        let lowerPath = path.lowercased()
        if lowerPath.hasPrefix("http://") || lowerPath.hasPrefix("https://") {
            if let url = URL(string: path),
               let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                path = comps.path
            } else if let schemeRange = path.range(of: "://") {
                let afterScheme = path[schemeRange.upperBound...]
                if let slashIdx = afterScheme.firstIndex(of: "/") {
                    path = String(afterScheme[slashIdx...])
                } else {
                    path = "/"
                }
            }
        }

        if let qIdx = path.firstIndex(of: "?") {
            path = String(path[..<qIdx])
        }
        if let hashIdx = path.firstIndex(of: "#") {
            path = String(path[..<hashIdx])
        }
        path = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if path.isEmpty {
            return "/"
        }
        if !path.hasPrefix("/") {
            path = "/" + path
        }

        // 先执行核心秘密/路径擦除，防路径片段夹带凭据或个人路径
        path = scrubText(path, maxLength: nil, redactURLsAndBlobs: false).text
            .replacingOccurrences(of: " ", with: "_")

        let idBoxes = [uuidSegmentBox, idTokenSegmentBox, longHexSegmentBox]
        for box in idBoxes {
            let range = NSRange(location: 0, length: path.utf16.count)
            path = box.regex.stringByReplacingMatches(
                in: path,
                options: [],
                range: range,
                withTemplate: ":id"
            )
        }

        if !path.hasPrefix("/") {
            path = "/" + path
        }
        if path.count > maxRouteTemplateLength {
            path = String(path.prefix(maxRouteTemplateLength))
        }
        return path
    }

    public static func normalizeEventName(_ rawEvent: String) -> String {
        let lower = normalizeControlAndANSI(rawEvent).text
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: " ", with: "_")
            .replacingOccurrences(of: "/", with: "_")
        let filteredScalars = lower.unicodeScalars.filter { scalar in
            (scalar.value >= 97 && scalar.value <= 122) // a-z
                || (scalar.value >= 48 && scalar.value <= 57) // 0-9
                || scalar == "_"
                || scalar == "."
                || scalar == ":"
                || scalar == "-"
        }
        let cleaned = String(String.UnicodeScalarView(filteredScalars))
        let capped = String(cleaned.prefix(maxEventNameLength))
        if capped.isEmpty {
            return "unknown_event"
        }
        let range = NSRange(location: 0, length: capped.utf16.count)
        if eventNameBox.regex.firstMatch(in: capped, options: [], range: range) != nil {
            return capped
        }
        return "unknown_event"
    }

    public static func normalizeErrorCode(_ raw: String?) -> (value: String?, scrubbedCount: Int) {
        guard let raw else { return (nil, 0) }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (nil, 0) }
        let res = scrubText(trimmed, maxLength: maxErrorCodeLength, redactURLsAndBlobs: true)
        let cleaned = res.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return (cleaned.isEmpty ? nil : cleaned, res.scrubbedCount)
    }

    public static func normalizeMethod(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let upper = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard !upper.isEmpty else { return nil }
        let allowedScalars = upper.unicodeScalars.filter { $0.value >= 65 && $0.value <= 90 }
        let cleaned = String(String.UnicodeScalarView(allowedScalars).prefix(16))
        return cleaned.isEmpty ? nil : cleaned
    }

    public static func scrubMeta(
        _ rawMeta: [String: DiagnosticMetaValue]?
    ) -> (meta: [String: DiagnosticMetaValue]?, scrubbedCount: Int) {
        guard let rawMeta, !rawMeta.isEmpty else {
            return (nil, 0)
        }

        var scrubbedCount = 0
        var sanitized: [String: DiagnosticMetaValue] = [:]

        for key in rawMeta.keys.sorted() {
            let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
            guard isValidMetaKey(trimmedKey) else {
                continue
            }
            if isSensitiveMetaKey(trimmedKey) {
                scrubbedCount += 1
                continue
            }
            guard sanitized.count < maxMetaKeys else {
                continue
            }
            guard let val = rawMeta[key] else { continue }
            switch val {
            case .string(let str):
                let res = scrubText(str, maxLength: maxMetaStringLength, redactURLsAndBlobs: true)
                scrubbedCount += res.scrubbedCount
                sanitized[trimmedKey] = .string(res.text)
            case .int(let intVal):
                sanitized[trimmedKey] = .int(intVal)
            case .double(let dblVal):
                guard dblVal.isFinite else {
                    scrubbedCount += 1
                    continue
                }
                sanitized[trimmedKey] = .double(dblVal)
            case .bool(let boolVal):
                sanitized[trimmedKey] = .bool(boolVal)
            }
        }

        return (sanitized.isEmpty ? nil : sanitized, scrubbedCount)
    }

    public static func sanitizeEvent(
        seq: Int,
        timestamp: Date,
        level: DiagnosticLevel,
        category: DiagnosticCategory,
        event: String,
        routeTemplate: String? = nil,
        method: String? = nil,
        httpStatus: Int? = nil,
        durationMs: Int? = nil,
        errorCode: String? = nil,
        hostHash: String? = nil,
        hostOrigin: String? = nil,
        meta: [String: DiagnosticMetaValue]? = nil
    ) -> (event: DiagnosticEvent, scrubbedCount: Int) {
        var totalScrubbed = 0

        let cleanEvent = normalizeEventName(event)
        let cleanRoute = routeTemplate.map { normalizeRouteTemplate($0) }
        let cleanMethod = normalizeMethod(method)
        let cleanStatus = httpStatus.map { min(599, max(0, $0)) }
        let cleanDuration = durationMs.map { min(600_000, max(0, $0)) }

        let (cleanErr, errScrubbed) = normalizeErrorCode(errorCode)
        totalScrubbed += errScrubbed

        let resolvedHostHash: String?
        if let hostHash, !hostHash.isEmpty {
            resolvedHostHash = isValidHostHash(hostHash) ? hostHash : Self.hostHash(for: hostHash)
        } else if let hostOrigin, !hostOrigin.isEmpty {
            resolvedHostHash = Self.hostHash(for: hostOrigin)
        } else {
            resolvedHostHash = nil
        }

        let (cleanMeta, metaScrubbed) = scrubMeta(meta)
        totalScrubbed += metaScrubbed

        let dto = DiagnosticEvent(
            seq: seq,
            ts: formatISO8601UTC(timestamp),
            level: level,
            category: category,
            event: cleanEvent,
            routeTemplate: cleanRoute,
            method: cleanMethod,
            httpStatus: cleanStatus,
            durationMs: cleanDuration,
            errorCode: cleanErr,
            hostHash: resolvedHostHash,
            meta: cleanMeta
        )
        return (dto, totalScrubbed)
    }
}

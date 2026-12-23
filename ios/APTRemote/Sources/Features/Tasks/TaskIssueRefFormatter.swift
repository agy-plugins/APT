import Foundation

public struct FormattedIssueRef: Equatable, Sendable {
    public let displayText: String
    public let externalURL: URL?

    public init(displayText: String, externalURL: URL?) {
        self.displayText = displayText
        self.externalURL = externalURL
    }
}

public enum TaskIssueRefFormatter {
    private static let dangerousSchemePrefixes: [String] = [
        "javascript:",
        "file:",
        "data:",
        "vbscript:",
        "about:",
        "blob:",
        "mailto:",
        "tel:",
    ]

    private static let tapdTypeSegments: Set<String> = [
        "story",
        "bug",
        "task",
        "stories",
        "bugs",
        "tasks",
    ]

    public static func format(_ raw: String) -> FormattedIssueRef {
        let filteredScalars = raw.unicodeScalars.filter { scalar in
            !(scalar.value <= 0x1F || scalar.value == 0x7F)
        }
        let cleaned = String(String.UnicodeScalarView(filteredScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard !cleaned.isEmpty else {
            return FormattedIssueRef(displayText: "", externalURL: nil)
        }

        let lower = cleaned.lowercased()
        let isURLOrSchemeCandidate = lower.contains("://")
            || dangerousSchemePrefixes.contains(where: { lower.hasPrefix($0) })

        guard isURLOrSchemeCandidate else {
            return FormattedIssueRef(displayText: cleaned, externalURL: nil)
        }

        guard let (url, components, host) = validateSafeHTTPSURL(cleaned) else {
            return FormattedIssueRef(displayText: cleaned, externalURL: nil)
        }

        let hostLower = host.lowercased()
        let segments = components.path.split(separator: "/").map(String.init)

        if (hostLower == "github.com" || hostLower == "www.github.com"),
           let githubDisplay = formatGitHubIssueRef(segments: segments) {
            return FormattedIssueRef(displayText: githubDisplay, externalURL: url)
        }

        if (hostLower == "tapd.cn" || hostLower.hasSuffix(".tapd.cn")),
           let tapdDisplay = formatTAPDRef(segments: segments) {
            return FormattedIssueRef(displayText: tapdDisplay, externalURL: url)
        }

        let normalizedHost: String
        if hostLower.hasPrefix("www."), host.count > 4 {
            normalizedHost = String(host.dropFirst(4))
        } else {
            normalizedHost = host
        }

        var trimmedPath = components.path
        while trimmedPath.hasSuffix("/") {
            trimmedPath.removeLast()
        }

        let compact = normalizedHost + trimmedPath
        return FormattedIssueRef(
            displayText: compact.isEmpty ? host : compact,
            externalURL: url
        )
    }

    private static func validateSafeHTTPSURL(
        _ candidate: String
    ) -> (url: URL, components: URLComponents, host: String)? {
        guard candidate.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
            return nil
        }

        if let schemeSep = candidate.range(of: "://") {
            let afterScheme = candidate[schemeSep.upperBound...]
            let authorityEnd = afterScheme.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? afterScheme.endIndex
            let authority = afterScheme[..<authorityEnd]
            if authority.contains("@") {
                return nil
            }
        }

        guard let url = URL(string: candidate),
              url.scheme?.lowercased() == "https",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = components.host,
              !host.isEmpty,
              host.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              !host.contains("@"),
              components.user == nil,
              components.password == nil else {
            return nil
        }

        return (url, components, host)
    }

    private static func formatGitHubIssueRef(segments: [String]) -> String? {
        guard segments.count >= 4 else { return nil }
        let owner = segments[0]
        let repo = segments[1]
        let kind = segments[2].lowercased()
        let number = segments[3]
        guard !owner.isEmpty,
              !repo.isEmpty,
              (kind == "issues" || kind == "pull"),
              isASCIIDigits(number) else {
            return nil
        }
        return "\(owner)/\(repo)#\(number)"
    }

    private static func formatTAPDRef(segments: [String]) -> String? {
        let lowerSegments = segments.map { $0.lowercased() }

        if let detailIdx = lowerSegments.lastIndex(where: { $0 == "detail" }),
           detailIdx + 1 < segments.count {
            let candidate = segments[detailIdx + 1]
            if isASCIIDigits(candidate) {
                return formatTAPDShortId(candidate)
            }
        }

        if let typeIdx = lowerSegments.firstIndex(where: { tapdTypeSegments.contains($0) }),
           typeIdx + 1 < segments.count {
            for idx in stride(from: segments.count - 1, through: typeIdx + 1, by: -1) {
                let candidate = segments[idx]
                if isASCIIDigits(candidate), candidate.count >= 6 {
                    return formatTAPDShortId(candidate)
                }
            }
        }

        return nil
    }

    private static func formatTAPDShortId(_ rawId: String) -> String {
        let shortId = rawId.count > 7 ? String(rawId.suffix(7)) : rawId
        return "TAPD-\(shortId)"
    }

    private static func isASCIIDigits(_ value: String) -> Bool {
        !value.isEmpty && value.unicodeScalars.allSatisfy { $0.value >= 0x30 && $0.value <= 0x39 }
    }
}

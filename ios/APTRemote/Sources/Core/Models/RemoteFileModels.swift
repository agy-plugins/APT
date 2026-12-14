import Foundation
import SwiftUI

public enum HostFileCategory: String, Codable, Sendable, Equatable, CaseIterable {
    case image
    case video
    case audio
    case pdf
    case markdown
    case sql
    case code
    case text
    case binary

    public static func infer(uri: String, mimeType: String? = nil, name: String? = nil, categoryHint: String? = nil) -> HostFileCategory {
        if let hint = categoryHint?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !hint.isEmpty {
            switch hint {
            case "image", "img": return .image
            case "video", "vid": return .video
            case "audio": return .audio
            case "pdf": return .pdf
            case "markdown", "md": return .markdown
            case "sql": return .sql
            case "code": return .code
            case "text", "txt": return .text
            default: break
            }
        }

        let lowerMime = (mimeType ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowerMime.hasPrefix("image/") { return .image }
        if lowerMime.hasPrefix("video/") { return .video }
        if lowerMime.hasPrefix("audio/") { return .audio }
        if lowerMime == "application/pdf" { return .pdf }
        if lowerMime == "text/markdown" || lowerMime == "text/x-markdown" { return .markdown }
        if lowerMime == "application/sql" || lowerMime == "text/x-sql" { return .sql }

        let nameExt = name.map { Self.fileExtension(from: $0) } ?? ""
        if !nameExt.isEmpty, let matched = Self.category(forExtension: nameExt) {
            return matched
        }
        let uriExt = Self.fileExtension(from: uri)
        if !uriExt.isEmpty, let matched = Self.category(forExtension: uriExt) {
            return matched
        }
        if lowerMime.hasPrefix("text/") || lowerMime.contains("json") || lowerMime.contains("xml") {
            return .text
        }
        return .binary
    }

    private static func category(forExtension ext: String) -> HostFileCategory? {
        switch ext {
        case "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tiff", "svg", "ico":
            return .image
        case "mp4", "mov", "m4v", "webm", "avi", "mkv":
            return .video
        case "mp3", "m4a", "wav", "aac", "flac", "ogg":
            return .audio
        case "pdf":
            return .pdf
        case "md", "markdown", "mdx":
            return .markdown
        case "sql", "sqlite":
            return .sql
        case "swift", "mjs", "cjs", "js", "ts", "tsx", "jsx", "py", "rs", "go", "java", "kt",
             "c", "cc", "cpp", "h", "hpp", "cs", "rb", "php", "css", "scss", "html", "htm",
             "xml", "yaml", "yml", "json", "jsonc", "sh", "bash", "zsh", "ps1", "toml", "plist", "xcconfig":
            return .code
        case "txt", "log", "csv", "tsv", "env", "ini", "conf", "gitignore":
            return .text
        default:
            return nil
        }
    }

    public static func fileExtension(from raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        let withoutQuery = normalized.split(separator: "?", maxSplits: 1).first.map(String.init) ?? normalized
        let withoutFrag = withoutQuery.split(separator: "#", maxSplits: 1).first.map(String.init) ?? withoutQuery
        let last = (withoutFrag as NSString).lastPathComponent
        return (last as NSString).pathExtension.lowercased()
    }

    public static func displayFileName(from rawUri: String) -> String {
        let trimmed = rawUri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "文件" }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        let withoutQuery = normalized.split(separator: "?", maxSplits: 1).first.map(String.init) ?? normalized
        let withoutFrag = withoutQuery.split(separator: "#", maxSplits: 1).first.map(String.init) ?? withoutQuery
        let decoded = withoutFrag.removingPercentEncoding ?? withoutFrag
        let last = (decoded as NSString).lastPathComponent
        return last.isEmpty ? decoded : last
    }

    public var systemImage: String {
        switch self {
        case .image: return "photo"
        case .video: return "play.fill"
        case .audio: return "waveform"
        case .pdf: return "doc.richtext"
        case .markdown: return "arrow.down.doc"
        case .sql: return "cylinder.split.1x2"
        case .code: return "chevron.left.forwardslash.chevron.right"
        case .text: return "doc.text"
        case .binary: return "doc"
        }
    }

    public var shortBadgeText: String? {
        switch self {
        case .markdown: return "M↓"
        default: return nil
        }
    }

    public func pillForegroundHex(isDark: Bool) -> String {
        switch self {
        case .sql:
            return isDark ? "#5EEAD4" : "#0F766E"
        case .markdown:
            return isDark ? "#6EE7B7" : "#047857"
        case .image:
            return isDark ? "#60A5FA" : "#1D4ED8"
        case .video:
            return isDark ? "#C084FC" : "#6D28D9"
        case .audio:
            return isDark ? "#A5B4FC" : "#4338CA"
        case .pdf:
            return isDark ? "#F87171" : "#B91C1C"
        case .code:
            return isDark ? "#93C5FD" : "#1D4ED8"
        case .text, .binary:
            return isDark ? "#CBD5E1" : "#334155"
        }
    }

    public func pillBackgroundAlpha(isDark: Bool) -> Double {
        isDark ? 0.15 : 0.10
    }

    public func pillForeground(isDark: Bool) -> Color {
        switch self {
        case .sql:
            return isDark ? Color(hex: 0x5EEAD4) : Color(hex: 0x0F766E)
        case .markdown:
            return isDark ? Color(hex: 0x6EE7B7) : Color(hex: 0x047857)
        case .image:
            return isDark ? Color(hex: 0x60A5FA) : Color(hex: 0x1D4ED8)
        case .video:
            return isDark ? Color(hex: 0xC084FC) : Color(hex: 0x6D28D9)
        case .audio:
            return isDark ? Color(hex: 0xA5B4FC) : Color(hex: 0x4338CA)
        case .pdf:
            return isDark ? Color(hex: 0xF87171) : Color(hex: 0xB91C1C)
        case .code:
            return isDark ? Color(hex: 0x93C5FD) : Color(hex: 0x1D4ED8)
        case .text, .binary:
            return isDark ? Color(hex: 0xCBD5E1) : Color(hex: 0x334155)
        }
    }

    public func pillBackground(isDark: Bool) -> Color {
        pillForeground(isDark: isDark).opacity(pillBackgroundAlpha(isDark: isDark))
    }
}

public struct RemoteFileRootDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String { uri }
    public let label: String
    public let uri: String

    public init(label: String, uri: String) {
        self.label = label
        self.uri = uri
    }
}

public struct RemoteFileEntryDTO: Codable, Sendable, Identifiable, Equatable {
    public var id: String { uri }
    public let name: String
    public let kind: String
    public let size: Int64
    public let mtimeMs: Int64
    public let mimeType: String
    public let category: String
    public let uri: String

    enum CodingKeys: String, CodingKey {
        case name, kind, size, mtimeMs, mimeType, category, uri
    }

    public var isDirectory: Bool {
        let lower = kind.lowercased()
        return lower == "dir" || lower == "directory"
    }

    public var resolvedCategory: HostFileCategory {
        HostFileCategory.infer(uri: uri, mimeType: mimeType, name: name, categoryHint: category)
    }

    public init(
        name: String,
        kind: String,
        size: Int64 = 0,
        mtimeMs: Int64 = 0,
        mimeType: String = "",
        category: String = "",
        uri: String
    ) {
        self.name = name
        self.kind = kind
        self.size = size
        self.mtimeMs = mtimeMs
        self.mimeType = mimeType
        self.category = category
        self.uri = uri
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedUri = try c.decodeIfPresent(String.self, forKey: .uri) ?? ""
        let decodedName = try c.decodeIfPresent(String.self, forKey: .name)
        self.uri = decodedUri
        self.name = (decodedName?.isEmpty == false) ? (decodedName ?? "") : HostFileCategory.displayFileName(from: decodedUri)
        self.kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "file"
        self.size = try c.decodeIfPresent(Int64.self, forKey: .size) ?? 0
        self.mtimeMs = try c.decodeIfPresent(Int64.self, forKey: .mtimeMs) ?? 0
        self.mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType) ?? ""
        self.category = try c.decodeIfPresent(String.self, forKey: .category) ?? ""
    }
}

public struct FilesListResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let scopeKey: String
    public let currentUri: String
    public let currentLabel: String
    public let parentUri: String?
    public let roots: [RemoteFileRootDTO]
    public let entries: [RemoteFileEntryDTO]

    enum CodingKeys: String, CodingKey {
        case ok, scopeKey, currentUri, currentLabel, parentUri, roots, entries
    }

    public init(
        ok: Bool = true,
        scopeKey: String,
        currentUri: String,
        currentLabel: String = "",
        parentUri: String? = nil,
        roots: [RemoteFileRootDTO] = [],
        entries: [RemoteFileEntryDTO] = []
    ) {
        self.ok = ok
        self.scopeKey = scopeKey
        self.currentUri = currentUri
        self.currentLabel = currentLabel
        self.parentUri = parentUri
        self.roots = roots
        self.entries = entries
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true
        self.scopeKey = try c.decodeIfPresent(String.self, forKey: .scopeKey) ?? ""
        let decodedUri = try c.decodeIfPresent(String.self, forKey: .currentUri) ?? ""
        self.currentUri = decodedUri
        let decodedLabel = try c.decodeIfPresent(String.self, forKey: .currentLabel) ?? ""
        self.currentLabel = decodedLabel.isEmpty ? decodedUri : decodedLabel
        let rawParent = try c.decodeIfPresent(String.self, forKey: .parentUri)
        self.parentUri = (rawParent?.isEmpty == true) ? nil : rawParent
        self.roots = try c.decodeIfPresent([RemoteFileRootDTO].self, forKey: .roots) ?? []
        self.entries = try c.decodeIfPresent([RemoteFileEntryDTO].self, forKey: .entries) ?? []
    }
}

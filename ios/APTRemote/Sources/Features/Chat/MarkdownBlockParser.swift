import Foundation

public enum MarkdownTableAlignment: Equatable, Sendable {
    case leading
    case center
    case trailing
}

public enum MarkdownInline: Equatable, Sendable {
    case text(String)
    case bold([MarkdownInline])
    case italic([MarkdownInline])
    case strikethrough([MarkdownInline])
    case code(String)
    case link(label: String, url: String)
    case fileChip(label: String, uri: String, category: HostFileCategory)
    case conversationChip(label: String, target: String)
    case threadRefChip(threadId: String)

    public var isInteractivePill: Bool {
        switch self {
        case .fileChip, .conversationChip, .threadRefChip, .link:
            return true
        case .bold(let children), .italic(let children), .strikethrough(let children):
            return children.contains(where: \.isInteractivePill)
        case .text, .code:
            return false
        }
    }
}

public struct MarkdownListItem: Equatable, Sendable {
    public let level: Int
    public let inlines: [MarkdownInline]

    public init(level: Int, inlines: [MarkdownInline]) {
        self.level = level
        self.inlines = inlines
    }
}

public struct MarkdownOrderedListItem: Equatable, Sendable {
    public let level: Int
    public let number: Int
    public let inlines: [MarkdownInline]

    public init(level: Int, number: Int, inlines: [MarkdownInline]) {
        self.level = level
        self.number = number
        self.inlines = inlines
    }
}

public enum MarkdownBlock: Equatable, Sendable {
    case heading(level: Int, inlines: [MarkdownInline])
    case paragraph(inlines: [MarkdownInline])
    case bulletList(items: [MarkdownListItem])
    case orderedList(items: [MarkdownOrderedListItem])
    case codeBlock(language: String?, code: String)
    case blockquote(blocks: [MarkdownBlock])
    case table(headers: [[MarkdownInline]], alignments: [MarkdownTableAlignment], rows: [[[MarkdownInline]]])
    case divider
}

private final class CachedMarkdownBlocks: NSObject, @unchecked Sendable {
    let blocks: [MarkdownBlock]

    init(blocks: [MarkdownBlock]) {
        self.blocks = blocks
    }
}

private final class MarkdownBlockParseCache: @unchecked Sendable {
    static let shared = MarkdownBlockParseCache()

    private let cache: NSCache<NSString, CachedMarkdownBlocks> = {
        let instance = NSCache<NSString, CachedMarkdownBlocks>()
        instance.countLimit = 256
        instance.totalCostLimit = 2 * 1024 * 1024
        return instance
    }()

    func get(_ key: String) -> [MarkdownBlock]? {
        cache.object(forKey: key as NSString)?.blocks
    }

    func set(_ blocks: [MarkdownBlock], for key: String, cost: Int) {
        cache.setObject(CachedMarkdownBlocks(blocks: blocks), forKey: key as NSString, cost: max(1, cost))
    }
}

public enum MarkdownBlockParser {
    public static let maxInlineRecursionDepth = 4
    public static let maxBlockquoteDepth = 8

    public static func parse(_ markdown: String) -> [MarkdownBlock] {
        guard !markdown.isEmpty else { return [] }
        let cacheEligible = markdown.utf8.count <= 262_144
        if cacheEligible, let cached = MarkdownBlockParseCache.shared.get(markdown) {
            return cached
        }
        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        let blocks = parseLines(lines, blockquoteDepth: 0)
        if cacheEligible {
            MarkdownBlockParseCache.shared.set(blocks, for: markdown, cost: max(1, markdown.utf16.count))
        }
        return blocks
    }

    public static func extractReferences(from markdown: String) -> (fileURIs: [String], threadRefs: [String]) {
        let blocks = parse(markdown)
        var files: [String] = []
        var threads: [String] = []
        collectReferences(from: blocks, files: &files, threads: &threads)
        return (files, threads)
    }

    private static func collectReferences(from blocks: [MarkdownBlock], files: inout [String], threads: inout [String]) {
        for block in blocks {
            switch block {
            case .heading(_, let inlines), .paragraph(let inlines):
                collectInlines(inlines, files: &files, threads: &threads)
            case .bulletList(let items):
                for item in items { collectInlines(item.inlines, files: &files, threads: &threads) }
            case .orderedList(let items):
                for item in items { collectInlines(item.inlines, files: &files, threads: &threads) }
            case .blockquote(let inner):
                collectReferences(from: inner, files: &files, threads: &threads)
            case .table(let headers, _, let rows):
                for h in headers { collectInlines(h, files: &files, threads: &threads) }
                for r in rows {
                    for cell in r { collectInlines(cell, files: &files, threads: &threads) }
                }
            case .codeBlock, .divider:
                break
            }
        }
    }

    private static func collectInlines(_ inlines: [MarkdownInline], files: inout [String], threads: inout [String]) {
        for inline in inlines {
            switch inline {
            case .fileChip(_, let uri, _):
                if !files.contains(uri) { files.append(uri) }
            case .conversationChip(_, let target):
                if !threads.contains(target) { threads.append(target) }
            case .threadRefChip(let tid):
                if !threads.contains(tid) { threads.append(tid) }
            case .bold(let children), .italic(let children), .strikethrough(let children):
                collectInlines(children, files: &files, threads: &threads)
            case .text, .code, .link:
                break
            }
        }
    }

    private static func parseLines(_ lines: [String], blockquoteDepth: Int = 0) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var idx = 0

        while idx < lines.count {
            let line = lines[idx]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                idx += 1
                continue
            }

            // 1. Fenced code block (``` or ~~~)
            if let fence = parseFenceHeader(trimmed) {
                idx += 1
                var codeLines: [String] = []
                while idx < lines.count {
                    let candidate = lines[idx].trimmingCharacters(in: .whitespaces)
                    if candidate.hasPrefix(fence.marker),
                       candidate.dropFirst(fence.marker.count).trimmingCharacters(in: .whitespaces).isEmpty {
                        idx += 1
                        break
                    }
                    codeLines.append(lines[idx])
                    idx += 1
                }
                blocks.append(.codeBlock(language: fence.language, code: codeLines.joined(separator: "\n")))
                continue
            }

            // 2. Horizontal rule (---, ***, ___)
            if isHorizontalRule(trimmed) {
                blocks.append(.divider)
                idx += 1
                continue
            }

            // 3. ATX Heading (# .. ####)
            if let heading = parseHeading(trimmed) {
                blocks.append(.heading(level: heading.level, inlines: parseInlines(heading.text)))
                idx += 1
                continue
            }

            // 4. Blockquote (> ...)
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while idx < lines.count {
                    let qt = lines[idx].trimmingCharacters(in: .whitespaces)
                    if qt.hasPrefix(">") {
                        var body = String(qt.dropFirst())
                        if body.hasPrefix(" ") {
                            body = String(body.dropFirst())
                        }
                        quoteLines.append(body)
                        idx += 1
                    } else if qt.isEmpty {
                        break
                    } else {
                        break
                    }
                }
                if blockquoteDepth < maxBlockquoteDepth {
                    blocks.append(.blockquote(blocks: parseLines(quoteLines, blockquoteDepth: blockquoteDepth + 1)))
                } else {
                    let joined = quoteLines
                        .map { $0.trimmingCharacters(in: .whitespaces) }
                        .filter { !$0.isEmpty }
                        .joined(separator: "\n")
                    if !joined.isEmpty {
                        blocks.append(.paragraph(inlines: parseInlines(joined)))
                    }
                }
                continue
            }

            // 5. GFM Table
            if idx + 1 < lines.count,
               trimmed.contains("|"),
               let alignments = parseTableSeparator(lines[idx + 1].trimmingCharacters(in: .whitespaces)) {
                let headerCells = splitTableRow(trimmed).map { parseInlines($0) }
                idx += 2
                var bodyRows: [[[MarkdownInline]]] = []
                while idx < lines.count {
                    let rowTrim = lines[idx].trimmingCharacters(in: .whitespaces)
                    if rowTrim.isEmpty || !rowTrim.contains("|") {
                        break
                    }
                    let cells = splitTableRow(rowTrim).map { parseInlines($0) }
                    bodyRows.append(cells)
                    idx += 1
                }
                blocks.append(.table(headers: headerCells, alignments: alignments, rows: bodyRows))
                continue
            }

            // 6. Bullet List (- , * , + , or • )
            if parseBulletLine(line) != nil {
                var items: [MarkdownListItem] = []
                while idx < lines.count {
                    if let parsed = parseBulletLine(lines[idx]) {
                        items.append(MarkdownListItem(level: parsed.level, inlines: parseInlines(parsed.content)))
                        idx += 1
                    } else {
                        break
                    }
                }
                blocks.append(.bulletList(items: items))
                continue
            }

            // 7. Ordered List (1. , 2) )
            if parseOrderedLine(line) != nil {
                var items: [MarkdownOrderedListItem] = []
                while idx < lines.count {
                    if let parsed = parseOrderedLine(lines[idx]) {
                        items.append(
                            MarkdownOrderedListItem(
                                level: parsed.level,
                                number: parsed.number,
                                inlines: parseInlines(parsed.content)
                            )
                        )
                        idx += 1
                    } else {
                        break
                    }
                }
                blocks.append(.orderedList(items: items))
                continue
            }

            // 8. Paragraph (collect contiguous lines that don't start another block)
            var paraLines: [String] = [trimmed]
            idx += 1
            while idx < lines.count {
                let nextLine = lines[idx]
                let nextTrim = nextLine.trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty
                    || parseFenceHeader(nextTrim) != nil
                    || isHorizontalRule(nextTrim)
                    || parseHeading(nextTrim) != nil
                    || nextTrim.hasPrefix(">")
                    || parseBulletLine(nextLine) != nil
                    || parseOrderedLine(nextLine) != nil {
                    break
                }
                if idx + 1 < lines.count,
                   nextTrim.contains("|"),
                   parseTableSeparator(lines[idx + 1].trimmingCharacters(in: .whitespaces)) != nil {
                    break
                }
                paraLines.append(nextTrim)
                idx += 1
            }
            blocks.append(.paragraph(inlines: parseInlines(paraLines.joined(separator: "\n"))))
        }

        return blocks
    }

    // MARK: - Block Helpers

    private static func parseFenceHeader(_ trimmed: String) -> (marker: String, language: String?)? {
        for ch in ["`", "~"] {
            let prefix = String(repeating: ch, count: 3)
            if trimmed.hasPrefix(prefix) {
                let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                return (prefix, lang.isEmpty ? nil : lang)
            }
        }
        return nil
    }

    private static func isHorizontalRule(_ trimmed: String) -> Bool {
        let stripped = trimmed.replacingOccurrences(of: " ", with: "")
        guard stripped.count >= 3 else { return false }
        let chars = Set(stripped)
        return chars.count == 1 && (chars.contains("-") || chars.contains("*") || chars.contains("_"))
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, text: String)? {
        var count = 0
        for ch in trimmed {
            if ch == "#" {
                count += 1
            } else {
                break
            }
        }
        guard (1...6).contains(count) else { return nil }
        let rest = trimmed.dropFirst(count)
        guard rest.first == " " || rest.first == "\t" else { return nil }
        let clean = String(rest).trimmingCharacters(in: .whitespaces)
        return (min(4, count), clean)
    }

    private static func leadingIndentSpaces(_ line: String) -> Int {
        var spaces = 0
        for ch in line {
            if ch == " " { spaces += 1 }
            else if ch == "\t" { spaces += 4 }
            else { break }
        }
        return spaces
    }

    private static func parseBulletLine(_ line: String) -> (level: Int, content: String)? {
        let indent = leadingIndentSpaces(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        for marker in ["- ", "* ", "+ ", "• ", "◦ "] {
            if trimmed.hasPrefix(marker) {
                let content = String(trimmed.dropFirst(marker.count)).trimmingCharacters(in: .whitespaces)
                let level = indent >= 2 || marker == "◦ " ? 1 : 0
                return (level, content)
            }
        }
        return nil
    }

    private static func parseOrderedLine(_ line: String) -> (level: Int, number: Int, content: String)? {
        let indent = leadingIndentSpaces(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        var digitCount = 0
        for ch in trimmed {
            if ch.isNumber { digitCount += 1 }
            else { break }
        }
        guard digitCount > 0, digitCount <= 4 else { return nil }
        let numStr = String(trimmed.prefix(digitCount))
        guard let num = Int(numStr) else { return nil }
        let afterDigits = trimmed.dropFirst(digitCount)
        guard afterDigits.hasPrefix(". ") || afterDigits.hasPrefix(") ") else { return nil }
        let content = String(afterDigits.dropFirst(2)).trimmingCharacters(in: .whitespaces)
        return (indent >= 2 ? 1 : 0, num, content)
    }

    private static func parseTableSeparator(_ trimmed: String) -> [MarkdownTableAlignment]? {
        guard trimmed.contains("|"), trimmed.contains("-") else { return nil }
        let cells = splitTableRow(trimmed)
        guard !cells.isEmpty else { return nil }
        var aligns: [MarkdownTableAlignment] = []
        for cell in cells {
            let c = cell.trimmingCharacters(in: .whitespaces)
            guard !c.isEmpty else { return nil }
            let startsColon = c.hasPrefix(":")
            let endsColon = c.hasSuffix(":")
            let core = c.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard core.count >= 1, core.allSatisfy({ $0 == "-" }) else { return nil }
            if startsColon && endsColon {
                aligns.append(.center)
            } else if endsColon {
                aligns.append(.trailing)
            } else {
                aligns.append(.leading)
            }
        }
        return aligns
    }

    private static func splitTableRow(_ trimmed: String) -> [String] {
        var working = trimmed
        if working.hasPrefix("|") { working = String(working.dropFirst()) }
        if working.hasSuffix("|") { working = String(working.dropLast()) }
        return working.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }

    // MARK: - Inline Parser

    public static func parseInlines(_ input: String, depth: Int = 0) -> [MarkdownInline] {
        guard !input.isEmpty else { return [] }
        let preIndex = MarkdownInlinePreIndex(input: input, includeEmphasis: depth < maxInlineRecursionDepth)
        return parseInlines(input, depth: depth, preIndex: preIndex)
    }

    private struct MarkdownInlinePreIndex {
        struct IndexedTarget {
            let index: String.Index
            let lineEnd: String.Index
        }

        let nextBacktickByOpen: [String.Index: IndexedTarget]
        let nextRightBracketByOpen: [String.Index: IndexedTarget]
        let matchingCloseParen: [String.Index: String.Index]
        let emphasisPairsByDelimiter: [String: [String.Index: Range<String.Index>]]

        init(input: String, includeEmphasis: Bool = true) {
            var ticks: [String.Index: IndexedTarget] = [:]
            var brackets: [String.Index: IndexedTarget] = [:]
            var hasDoubleStar = false
            var hasDoubleUnderscore = false
            var hasDoubleTilde = false

            var lastTick: String.Index?
            var lastRightBracket: String.Index?
            var currentLineEnd: String.Index = input.endIndex
            var prevCh: Character?

            // 逆序单遍扫描 O(n)：预构建反引号配对、`[` -> 最近 `]`、当前行尾 `\n` 与定界符存在标记
            for i in input.indices.reversed() {
                let ch = input[i]
                if ch == "\n" {
                    currentLineEnd = i
                } else if ch == "`" {
                    if let lastTick {
                        ticks[i] = IndexedTarget(index: lastTick, lineEnd: currentLineEnd)
                    }
                    lastTick = i
                } else if ch == "[" {
                    if let lastRightBracket {
                        brackets[i] = IndexedTarget(index: lastRightBracket, lineEnd: currentLineEnd)
                    }
                } else if ch == "]" {
                    lastRightBracket = i
                } else if includeEmphasis {
                    if ch == "*" && prevCh == "*" {
                        hasDoubleStar = true
                    } else if ch == "_" && prevCh == "_" {
                        hasDoubleUnderscore = true
                    } else if ch == "~" && prevCh == "~" {
                        hasDoubleTilde = true
                    }
                }
                prevCh = ch
            }

            // 正序单遍栈扫描 O(n)：同单行括号配对表（遇到 `\n` 清空栈）
            var parens: [String.Index: String.Index] = [:]
            var parenStack: [String.Index] = []
            for i in input.indices {
                let ch = input[i]
                if ch == "\n" {
                    parenStack.removeAll(keepingCapacity: true)
                } else if ch == "(" {
                    parenStack.append(i)
                } else if ch == ")", let openIdx = parenStack.popLast() {
                    parens[openIdx] = i
                }
            }

            self.nextBacktickByOpen = ticks
            self.nextRightBracketByOpen = brackets
            self.matchingCloseParen = parens

            var pairs: [String: [String.Index: Range<String.Index>]] = [:]
            if includeEmphasis {
                if hasDoubleStar {
                    pairs["**"] = MarkdownBlockParser.buildEmphasisPairs(
                        for: "**",
                        delimChar: "*",
                        in: input,
                        nextBacktickByOpen: ticks,
                        nextRightBracketByOpen: brackets,
                        matchingCloseParen: parens
                    )
                }
                if hasDoubleUnderscore {
                    pairs["__"] = MarkdownBlockParser.buildEmphasisPairs(
                        for: "__",
                        delimChar: "_",
                        in: input,
                        nextBacktickByOpen: ticks,
                        nextRightBracketByOpen: brackets,
                        matchingCloseParen: parens
                    )
                }
                if hasDoubleTilde {
                    pairs["~~"] = MarkdownBlockParser.buildEmphasisPairs(
                        for: "~~",
                        delimChar: "~",
                        in: input,
                        nextBacktickByOpen: ticks,
                        nextRightBracketByOpen: brackets,
                        matchingCloseParen: parens
                    )
                }
            }
            self.emphasisPairsByDelimiter = pairs
        }
    }

    private static func parseInlines(
        _ input: String,
        depth: Int,
        preIndex: MarkdownInlinePreIndex
    ) -> [MarkdownInline] {
        guard !input.isEmpty else { return [] }
        var result: [MarkdownInline] = []
        var buffer = ""
        var idx = input.startIndex
        var italicDeadUntil: String.Index?

        func flushBuffer() {
            if !buffer.isEmpty {
                result.append(.text(buffer))
                buffer = ""
            }
        }

        while idx < input.endIndex {
            let ch = input[idx]

            // 1. Escaped char (`\*`, `\[`, etc.)
            if ch == "\\" {
                let nextIdx = input.index(after: idx)
                if nextIdx < input.endIndex {
                    buffer.append(input[nextIdx])
                    idx = input.index(after: nextIdx)
                    continue
                }
            }

            // 2. Inline code `...` (O(1) 查表)
            if ch == "`", let closeIdx = preIndex.nextBacktickByOpen[idx]?.index {
                let afterOpen = input.index(after: idx)
                let codeText = String(input[afterOpen..<closeIdx])
                if !codeText.isEmpty {
                    flushBuffer()
                    if codeText.hasPrefix("file:///") {
                        let cat = HostFileCategory.infer(uri: codeText)
                        result.append(.fileChip(label: HostFileCategory.displayFileName(from: codeText), uri: codeText, category: cat))
                    } else if codeText.hasPrefix("conversation://") {
                        let target = String(codeText.dropFirst("conversation://".count))
                        result.append(.conversationChip(label: target, target: target))
                    } else if let thrMatch = matchThreadRef(in: codeText, from: codeText.startIndex),
                              thrMatch.nextIndex == codeText.endIndex {
                        result.append(.threadRefChip(threadId: thrMatch.threadId))
                    } else {
                        result.append(.code(codeText))
                    }
                    idx = input.index(after: closeIdx)
                    continue
                }
            }

            // 3. Markdown link [label](target) (O(1) 预索引配对查表)
            if ch == "[", let parsedLink = matchMarkdownLinkFast(in: input, from: idx, preIndex: preIndex) {
                let label = parsedLink.label
                let target = parsedLink.target
                if target.hasPrefix("file:///") || target.hasPrefix("file://") {
                    flushBuffer()
                    let cat = HostFileCategory.infer(uri: target, name: label)
                    result.append(.fileChip(label: label, uri: target, category: cat))
                } else if target.hasPrefix("conversation://") {
                    flushBuffer()
                    let convTarget = String(target.dropFirst("conversation://".count))
                    result.append(.conversationChip(label: label, target: convTarget))
                } else if target.lowercased().hasPrefix("http://") || target.lowercased().hasPrefix("https://") {
                    flushBuffer()
                    result.append(.link(label: label, url: target))
                } else if looksLikeWorkspaceFilePath(target) {
                    flushBuffer()
                    let cat = HostFileCategory.infer(uri: target, name: label)
                    result.append(.fileChip(label: label, uri: target, category: cat))
                } else {
                    buffer.append(label)
                }
                idx = parsedLink.nextIndex
                continue
            }

            // 4. Bold **...** or __...__ (受 maxInlineRecursionDepth 限制；O(1) 栈配对查表)
            if depth < maxInlineRecursionDepth,
               (ch == "*" || ch == "_"),
               let second = input.index(idx, offsetBy: 1, limitedBy: input.endIndex),
               second < input.endIndex,
               input[second] == ch {
                let delimiter = String(repeating: ch, count: 2)
                let afterOpen = input.index(after: second)
                if afterOpen < input.endIndex,
                   let range = preIndex.emphasisPairsByDelimiter[delimiter]?[idx] {
                    let inner = String(input[afterOpen..<range.lowerBound])
                    if !inner.isEmpty {
                        flushBuffer()
                        let parsedChildren = parseInlines(inner, depth: depth + 1)
                        result.append(.bold(parsedChildren.isEmpty ? [.text(inner)] : parsedChildren))
                        idx = range.upperBound
                        continue
                    }
                }
            }

            // 5. Strikethrough ~~...~~ (O(1) 栈配对查表)
            if depth < maxInlineRecursionDepth,
               ch == "~",
               let second = input.index(idx, offsetBy: 1, limitedBy: input.endIndex),
               second < input.endIndex,
               input[second] == "~" {
                let afterOpen = input.index(after: second)
                if afterOpen < input.endIndex,
                   let range = preIndex.emphasisPairsByDelimiter["~~"]?[idx] {
                    let inner = String(input[afterOpen..<range.lowerBound])
                    if !inner.isEmpty {
                        flushBuffer()
                        let parsedChildren = parseInlines(inner, depth: depth + 1)
                        result.append(.strikethrough(parsedChildren.isEmpty ? [.text(inner)] : parsedChildren))
                        idx = range.upperBound
                        continue
                    }
                }
            }

            // 6. Italic *...* (内含 O(1) 链接/反引号查表与行内死区边界)
            if depth < maxInlineRecursionDepth,
               ch == "*",
               italicDeadUntil.map({ idx >= $0 }) ?? true {
                let afterOpen = input.index(after: idx)
                if afterOpen < input.endIndex,
                   !input[afterOpen].isWhitespace,
                   input[afterOpen] != "*" {
                    let italicRes = findClosingItalicStar(in: input, from: afterOpen, preIndex: preIndex)
                    if let range = italicRes.range {
                        let inner = String(input[afterOpen..<range.lowerBound])
                        if !inner.isEmpty && !inner.contains("\n") {
                            flushBuffer()
                            let parsedChildren = parseInlines(inner, depth: depth + 1)
                            result.append(.italic(parsedChildren.isEmpty ? [.text(inner)] : parsedChildren))
                            idx = range.upperBound
                            continue
                        }
                    } else if let deadUntil = italicRes.deadUntil {
                        italicDeadUntil = deadUntil
                    }
                }
            }

            // 7. Bare file:///... URI
            if ch == "f", input[idx...].hasPrefix("file:///") {
                let tokenEnd = scanURITokenEnd(in: input, from: idx)
                let rawUri = String(input[idx..<tokenEnd])
                flushBuffer()
                let cat = HostFileCategory.infer(uri: rawUri)
                result.append(.fileChip(label: HostFileCategory.displayFileName(from: rawUri), uri: rawUri, category: cat))
                idx = tokenEnd
                continue
            }

            // 8. Bare conversation://... URI
            if ch == "c", input[idx...].hasPrefix("conversation://") {
                let tokenEnd = scanURITokenEnd(in: input, from: idx)
                let rawUri = String(input[idx..<tokenEnd])
                let convTarget = String(rawUri.dropFirst("conversation://".count))
                flushBuffer()
                result.append(.conversationChip(label: convTarget, target: convTarget))
                idx = tokenEnd
                continue
            }

            // 9. Bare https:// or http:// URL
            if ch == "h", (input[idx...].hasPrefix("https://") || input[idx...].hasPrefix("http://")) {
                let tokenEnd = scanURITokenEnd(in: input, from: idx)
                let urlStr = String(input[idx..<tokenEnd])
                flushBuffer()
                result.append(.link(label: urlStr, url: urlStr))
                idx = tokenEnd
                continue
            }

            // 10. Bare thr-NNN thread reference
            if ch == "t",
               isWordBoundaryBefore(in: input, index: idx),
               let thrMatch = matchThreadRef(in: input, from: idx) {
                flushBuffer()
                result.append(.threadRefChip(threadId: thrMatch.threadId))
                idx = thrMatch.nextIndex
                continue
            }

            buffer.append(ch)
            idx = input.index(after: idx)
        }

        flushBuffer()
        return mergeAdjacentText(result)
    }

    private static func isEmphasisOpenPreceding(_ ch: Character?) -> Bool {
        guard let ch else { return true }
        return ch.isWhitespace
            || ch == "("
            || ch == "["
            || ch == "{"
            || ch == "（"
            || ch == "【"
            || ch == "「"
            || ch == "《"
    }

    private static func buildEmphasisPairs(
        for delimiter: String,
        delimChar: Character,
        in input: String,
        nextBacktickByOpen: [String.Index: MarkdownInlinePreIndex.IndexedTarget],
        nextRightBracketByOpen: [String.Index: MarkdownInlinePreIndex.IndexedTarget],
        matchingCloseParen: [String.Index: String.Index]
    ) -> [String.Index: Range<String.Index>] {
        var pairs: [String.Index: Range<String.Index>] = [:]
        var openerStack: [String.Index] = []
        var cursor = input.startIndex

        while cursor < input.endIndex {
            let ch = input[cursor]
            if ch == "\\" {
                let next = input.index(after: cursor)
                cursor = next < input.endIndex ? input.index(after: next) : next
                continue
            }
            if ch == "`",
               let closeTick = nextBacktickByOpen[cursor]?.index,
               closeTick > input.index(after: cursor) {
                cursor = input.index(after: closeTick)
                continue
            }
            if ch == "[", let linkEnd = matchMarkdownLinkEndFast(
                in: input,
                from: cursor,
                nextRightBracketByOpen: nextRightBracketByOpen,
                matchingCloseParen: matchingCloseParen,
                singleLineOnly: false
            )?.nextIndex {
                cursor = linkEnd
                continue
            }
            if ch == delimChar {
                let runStart = cursor
                var runEnd = input.index(after: runStart)
                var runCount = 1
                while runEnd < input.endIndex, input[runEnd] == delimChar {
                    runEnd = input.index(after: runEnd)
                    runCount += 1
                }
                guard runCount >= 2 else {
                    cursor = runEnd
                    continue
                }

                let prevChar: Character? = runStart > input.startIndex ? input[input.index(before: runStart)] : nil
                let nextChar: Character? = runEnd < input.endIndex ? input[runEnd] : nil
                let isPrevOpen = isEmphasisOpenPreceding(prevChar)
                let isNextBlank = (nextChar == nil) || (nextChar?.isWhitespace ?? true)

                if delimiter == "__" {
                    let prevASCIIWord = prevChar.map { ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == "_" } ?? false
                    let nextASCIIWord = nextChar.map { ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == "_" } ?? false
                    if prevASCIIWord && nextASCIIWord {
                        cursor = runEnd
                        continue
                    }
                    if !isPrevOpen && !nextASCIIWord && !openerStack.isEmpty {
                        var remainingPairs = runCount / 2
                        var pairStart = runStart
                        while remainingPairs > 0, let openPos = openerStack.popLast() {
                            let pairEnd = input.index(pairStart, offsetBy: 2)
                            pairs[openPos] = pairStart..<pairEnd
                            pairStart = pairEnd
                            remainingPairs -= 1
                        }
                        cursor = runEnd
                        continue
                    }
                    if !prevASCIIWord && !isNextBlank {
                        var remainingPairs = runCount / 2
                        var pairStart = runStart
                        while remainingPairs > 0 {
                            openerStack.append(pairStart)
                            pairStart = input.index(pairStart, offsetBy: 2)
                            remainingPairs -= 1
                        }
                    }
                    cursor = runEnd
                    continue
                }

                // `**` 与 `~~`：闭合优先于嵌套开（当处于前非空非开括号上下文且栈非空时）
                if !isPrevOpen && !openerStack.isEmpty {
                    if delimiter == "**",
                       runCount == 3,
                       nextChar == nil || (!nextChar!.isLetter && !nextChar!.isNumber) {
                        // 如 ***hello*** 或 **bold *italic***：让第 1 个 `*` 留给内层斜体闭合，用后 2 个 `*` 闭合外层加粗
                        if let openPos = openerStack.popLast() {
                            let closeStart = input.index(after: runStart)
                            pairs[openPos] = closeStart..<runEnd
                        }
                        cursor = runEnd
                        continue
                    }
                    var remainingPairs = runCount / 2
                    var pairStart = runStart
                    while remainingPairs > 0, let openPos = openerStack.popLast() {
                        let pairEnd = input.index(pairStart, offsetBy: 2)
                        pairs[openPos] = pairStart..<pairEnd
                        pairStart = pairEnd
                        remainingPairs -= 1
                    }
                    cursor = runEnd
                    continue
                }

                if !isNextBlank {
                    var remainingPairs = runCount / 2
                    var pairStart = runStart
                    while remainingPairs > 0 {
                        openerStack.append(pairStart)
                        pairStart = input.index(pairStart, offsetBy: 2)
                        remainingPairs -= 1
                    }
                }
                cursor = runEnd
                continue
            }
            cursor = input.index(after: cursor)
        }

        return pairs
    }

    private static func findClosingItalicStar(
        in input: String,
        from afterOpen: String.Index,
        preIndex: MarkdownInlinePreIndex
    ) -> (range: Range<String.Index>?, deadUntil: String.Index?) {
        var cursor = afterOpen
        while cursor < input.endIndex {
            let ch = input[cursor]
            if ch == "\n" {
                return (nil, cursor)
            }
            if ch == "\\" {
                let next = input.index(after: cursor)
                if next < input.endIndex, input[next] == "\n" {
                    return (nil, next)
                }
                cursor = next < input.endIndex ? input.index(after: next) : next
                continue
            }
            if ch == "`",
               let tick = preIndex.nextBacktickByOpen[cursor],
               tick.index > input.index(after: cursor) {
                if tick.index >= tick.lineEnd {
                    return (nil, tick.lineEnd)
                }
                cursor = input.index(after: tick.index)
                continue
            }
            if ch == "[", let linkRes = matchMarkdownLinkEndFast(
                in: input,
                from: cursor,
                nextRightBracketByOpen: preIndex.nextRightBracketByOpen,
                matchingCloseParen: preIndex.matchingCloseParen,
                singleLineOnly: true
            ) {
                if linkRes.crossedNewline {
                    return (nil, linkRes.lineEnd)
                }
                cursor = linkRes.nextIndex
                continue
            }
            if ch == "*" {
                let runStart = cursor
                var runEnd = input.index(after: runStart)
                var runLen = 1
                while runEnd < input.endIndex, input[runEnd] == "*" {
                    runEnd = input.index(after: runEnd)
                    runLen += 1
                }
                let prevIsNonWhitespace = runStart > input.startIndex
                    && !input[input.index(before: runStart)].isWhitespace
                if prevIsNonWhitespace && (runLen == 1 || runLen % 2 == 1) {
                    return (runStart..<input.index(after: runStart), nil)
                }
                // 空白前导（如 " ***x"）或偶数长度（如 "**"/"****"）整体跳过，避免劈开残余 `*`
                cursor = runEnd
                continue
            }
            cursor = input.index(after: cursor)
        }
        return (nil, input.endIndex)
    }

    private static func matchMarkdownLinkEndFast(
        in input: String,
        from start: String.Index,
        nextRightBracketByOpen: [String.Index: MarkdownInlinePreIndex.IndexedTarget],
        matchingCloseParen: [String.Index: String.Index],
        singleLineOnly: Bool
    ) -> (nextIndex: String.Index, crossedNewline: Bool, lineEnd: String.Index)? {
        guard let bracketTarget = nextRightBracketByOpen[start] else { return nil }
        let closeBracket = bracketTarget.index
        let afterCloseBracket = input.index(after: closeBracket)
        guard afterCloseBracket < input.endIndex, input[afterCloseBracket] == "(" else { return nil }
        guard let closeParen = matchingCloseParen[afterCloseBracket] else { return nil }
        let crossed = singleLineOnly && closeBracket >= bracketTarget.lineEnd
        return (input.index(after: closeParen), crossed, bracketTarget.lineEnd)
    }

    private static func matchMarkdownLinkFast(
        in input: String,
        from start: String.Index,
        preIndex: MarkdownInlinePreIndex
    ) -> (label: String, target: String, nextIndex: String.Index)? {
        guard let closeBracket = preIndex.nextRightBracketByOpen[start]?.index else { return nil }
        let afterCloseBracket = input.index(after: closeBracket)
        guard afterCloseBracket < input.endIndex, input[afterCloseBracket] == "(" else { return nil }
        guard let closeParen = preIndex.matchingCloseParen[afterCloseBracket] else { return nil }

        let afterBracket = input.index(after: start)
        let targetStart = input.index(after: afterCloseBracket)
        var label = String(input[afterBracket..<closeBracket])
        if label.count >= 2, label.hasPrefix("`"), label.hasSuffix("`") {
            let inner = String(label.dropFirst().dropLast())
            if !inner.isEmpty, !inner.contains("`") {
                label = inner
            }
        }
        let rawTarget = String(input[targetStart..<closeParen]).trimmingCharacters(in: .whitespaces)
        let target = stripLineRangeFragment(rawTarget)
        let resolvedLabel = label.isEmpty ? HostFileCategory.displayFileName(from: target) : label
        return (resolvedLabel, target, input.index(after: closeParen))
    }

    private static func stripLineRangeFragment(_ target: String) -> String {
        if let hashRange = target.range(of: "#L", options: .caseInsensitive),
           target.hasPrefix("file:///") || looksLikeWorkspaceFilePath(target) {
            return String(target[..<hashRange.lowerBound])
        }
        return target
    }

    private static func looksLikeWorkspaceFilePath(_ target: String) -> Bool {
        if target.hasPrefix("/") || target.hasPrefix("./") || target.hasPrefix("../") || target.hasPrefix(".agents/") {
            return true
        }
        if target.count >= 3 {
            let chars = Array(target.prefix(3))
            if chars[0].isLetter && chars[1] == ":" && (chars[2] == "/" || chars[2] == "\\") {
                return true
            }
        }
        return false
    }

    private static func scanURITokenEnd(in input: String, from start: String.Index) -> String.Index {
        var cursor = start
        let stopChars: Set<Character> = [" ", "\t", "\n", "<", ">", "\"", "'", "。", "，", "；", "、", "）", "】", "]"]
        while cursor < input.endIndex {
            let ch = input[cursor]
            if stopChars.contains(ch) { break }
            cursor = input.index(after: cursor)
        }
        // Trim trailing punctuation like .,;:) if unbalanced (single pass bracket count)
        var openCount = 0
        var closeCount = 0
        for ch in input[start..<cursor] {
            if ch == "(" {
                openCount += 1
            } else if ch == ")" {
                closeCount += 1
            }
        }
        var end = cursor
        while end > start {
            let prev = input.index(before: end)
            let last = input[prev]
            if last == "." || last == "," || last == ";" || last == ":" || last == ")" {
                if last == ")" {
                    if closeCount <= openCount { break }
                    closeCount -= 1
                }
                end = prev
            } else {
                break
            }
        }
        return end
    }

    private static func isWordBoundaryBefore(in input: String, index: String.Index) -> Bool {
        guard index > input.startIndex else { return true }
        let prev = input[input.index(before: index)]
        return !prev.isLetter && !prev.isNumber && prev != "-" && prev != "_" && prev != "/"
    }

    private static func matchThreadRef(in input: String, from start: String.Index) -> (threadId: String, nextIndex: String.Index)? {
        guard input[start...].hasPrefix("thr-") else { return nil }
        var cursor = input.index(start, offsetBy: 4)
        var digitCount = 0
        while cursor < input.endIndex, input[cursor].isNumber {
            digitCount += 1
            cursor = input.index(after: cursor)
        }
        guard digitCount >= 1 else { return nil }
        if cursor < input.endIndex {
            let nextChar = input[cursor]
            if nextChar.isLetter || nextChar.isNumber || nextChar == "-" || nextChar == "_" {
                return nil
            }
        }
        return (String(input[start..<cursor]), cursor)
    }

    private static func mergeAdjacentText(_ items: [MarkdownInline]) -> [MarkdownInline] {
        var merged: [MarkdownInline] = []
        merged.reserveCapacity(items.count)
        var pendingText = ""

        for item in items {
            if case .text(let s) = item {
                pendingText.append(s)
            } else {
                if !pendingText.isEmpty {
                    merged.append(.text(pendingText))
                    pendingText = ""
                }
                merged.append(item)
            }
        }
        if !pendingText.isEmpty {
            merged.append(.text(pendingText))
        }
        return merged
    }
}

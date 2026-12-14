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
        var result: [MarkdownInline] = []
        var buffer = ""
        var idx = input.startIndex

        // O(n) 失配后缀与确定无闭合起点记忆：防止未闭合定界符（含混合定界符）触发 O(n^2) 回溯退化
        var backtickDeadFrom: String.Index?
        var linkDeadFrom: String.Index?
        var failedLinkUntilBracket: String.Index?
        var linkNoCloseParenWindow: (afterLastCloseParen: String.Index, stopAt: String.Index)?
        var deadEmphasisFrom: [String: String.Index] = [:]
        var failedEmphasisStarts: [String: Set<String.Index>] = [:]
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

            // 2. Inline code `...`
            if ch == "`", backtickDeadFrom.map({ idx < $0 }) ?? true {
                let afterOpen = input.index(after: idx)
                if let closeIdx = input[afterOpen...].firstIndex(of: "`") {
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
                } else {
                    backtickDeadFrom = idx
                }
            }

            // 3. Markdown link [label](target)
            let inNoCloseParenWindow = linkNoCloseParenWindow.map { idx > $0.afterLastCloseParen && idx < $0.stopAt } ?? false
            if ch == "[",
               !inNoCloseParenWindow,
               linkDeadFrom.map({ idx < $0 }) ?? true,
               failedLinkUntilBracket.map({ idx >= $0 }) ?? true {
                let linkResult = matchMarkdownLink(in: input, from: idx)
                if let parsedLink = linkResult.match {
                    flushBuffer()
                    let label = parsedLink.label
                    let target = parsedLink.target
                    if target.hasPrefix("file:///") || target.hasPrefix("file://") {
                        let cat = HostFileCategory.infer(uri: target, name: label)
                        result.append(.fileChip(label: label, uri: target, category: cat))
                    } else if target.hasPrefix("conversation://") {
                        let convTarget = String(target.dropFirst("conversation://".count))
                        result.append(.conversationChip(label: label, target: convTarget))
                    } else if target.lowercased().hasPrefix("http://") || target.lowercased().hasPrefix("https://") {
                        result.append(.link(label: label, url: target))
                    } else if looksLikeWorkspaceFilePath(target) {
                        let cat = HostFileCategory.infer(uri: target, name: label)
                        result.append(.fileChip(label: label, uri: target, category: cat))
                    } else {
                        result.append(.text(label))
                    }
                    idx = parsedLink.nextIndex
                    continue
                } else {
                    if let failUntil = linkResult.failedUntil {
                        if let existing = failedLinkUntilBracket {
                            if failUntil > existing { failedLinkUntilBracket = failUntil }
                        } else {
                            failedLinkUntilBracket = failUntil
                        }
                    } else {
                        linkDeadFrom = idx
                    }
                    if let lastClose = linkResult.lastCloseParen, let stopAt = linkResult.scanStoppedAt {
                        linkNoCloseParenWindow = (lastClose, stopAt)
                    }
                }
            }

            // 4. Bold **...** or __...__ (受 maxInlineRecursionDepth 限制防止深层畸形嵌套)
            if depth < maxInlineRecursionDepth,
               (ch == "*" || ch == "_"),
               let second = input.index(idx, offsetBy: 1, limitedBy: input.endIndex),
               second < input.endIndex,
               input[second] == ch {
                let delimiter = String(repeating: ch, count: 2)
                let afterOpen = input.index(after: second)
                let canOpenBoundary: Bool = {
                    guard afterOpen < input.endIndex, !input[afterOpen].isWhitespace else { return false }
                    if ch == "_", idx > input.startIndex {
                        let prev = input[input.index(before: idx)]
                        if (prev.isASCII && (prev.isLetter || prev.isNumber)) || prev == "_" {
                            return false
                        }
                    }
                    return true
                }()
                let notDead = deadEmphasisFrom[delimiter].map({ idx < $0 }) ?? true
                let notFailed = failedEmphasisStarts[delimiter]?.contains(idx) != true
                if canOpenBoundary, notDead, notFailed {
                    let matchRes = findClosingEmphasisDelimiter(
                        delimiter,
                        in: input,
                        openStart: idx,
                        from: afterOpen,
                        backtickDeadFrom: &backtickDeadFrom
                    )
                    if let range = matchRes.range {
                        let inner = String(input[afterOpen..<range.lowerBound])
                        if !inner.isEmpty {
                            flushBuffer()
                            let parsedChildren = parseInlines(inner, depth: depth + 1)
                            result.append(.bold(parsedChildren.isEmpty ? [.text(inner)] : parsedChildren))
                            idx = range.upperBound
                            continue
                        }
                    } else {
                        if matchRes.deadToEnd {
                            deadEmphasisFrom[delimiter] = idx
                        } else if !matchRes.failedStarts.isEmpty {
                            failedEmphasisStarts[delimiter, default: []].formUnion(matchRes.failedStarts)
                        }
                    }
                }
            }

            // 5. Strikethrough ~~...~~
            if depth < maxInlineRecursionDepth,
               ch == "~",
               let second = input.index(idx, offsetBy: 1, limitedBy: input.endIndex),
               second < input.endIndex,
               input[second] == "~" {
                let afterOpen = input.index(after: second)
                let notDead = deadEmphasisFrom["~~"].map({ idx < $0 }) ?? true
                let notFailed = failedEmphasisStarts["~~"]?.contains(idx) != true
                if afterOpen < input.endIndex,
                   !input[afterOpen].isWhitespace,
                   notDead,
                   notFailed {
                    let matchRes = findClosingEmphasisDelimiter(
                        "~~",
                        in: input,
                        openStart: idx,
                        from: afterOpen,
                        backtickDeadFrom: &backtickDeadFrom
                    )
                    if let range = matchRes.range {
                        let inner = String(input[afterOpen..<range.lowerBound])
                        if !inner.isEmpty {
                            flushBuffer()
                            let parsedChildren = parseInlines(inner, depth: depth + 1)
                            result.append(.strikethrough(parsedChildren.isEmpty ? [.text(inner)] : parsedChildren))
                            idx = range.upperBound
                            continue
                        }
                    } else {
                        if matchRes.deadToEnd {
                            deadEmphasisFrom["~~"] = idx
                        } else if !matchRes.failedStarts.isEmpty {
                            failedEmphasisStarts["~~", default: []].formUnion(matchRes.failedStarts)
                        }
                    }
                }
            }

            // 6. Italic *...*
            if depth < maxInlineRecursionDepth,
               ch == "*",
               italicDeadUntil.map({ idx >= $0 }) ?? true {
                let afterOpen = input.index(after: idx)
                if afterOpen < input.endIndex,
                   !input[afterOpen].isWhitespace,
                   input[afterOpen] != "*" {
                    let italicRes = findClosingItalicStar(
                        in: input,
                        from: afterOpen,
                        backtickDeadFrom: &backtickDeadFrom
                    )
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

    private static func findClosingEmphasisDelimiter(
        _ delimiter: String,
        in input: String,
        openStart: String.Index,
        from afterOpen: String.Index,
        backtickDeadFrom: inout String.Index?
    ) -> (range: Range<String.Index>?, deadToEnd: Bool, failedStarts: [String.Index]) {
        var cursor = afterOpen
        var nesting = 0
        var sawNonDelimContent = false
        var sawPotentialCloser = false
        var stackExact = true
        var unmatchedOpeners: [String.Index] = [openStart]
        let delimChar = delimiter.first

        while cursor < input.endIndex {
            let ch = input[cursor]
            if ch == "\\" {
                sawNonDelimContent = true
                let next = input.index(after: cursor)
                cursor = next < input.endIndex ? input.index(after: next) : next
                continue
            }
            if ch == "`" {
                sawNonDelimContent = true
                if backtickDeadFrom.map({ cursor < $0 }) ?? true {
                    let afterTick = input.index(after: cursor)
                    if let closeTick = input[afterTick...].firstIndex(of: "`") {
                        cursor = input.index(after: closeTick)
                        continue
                    } else {
                        backtickDeadFrom = cursor
                    }
                }
            }
            if ch == "[", let link = matchMarkdownLink(in: input, from: cursor).match {
                sawNonDelimContent = true
                cursor = link.nextIndex
                continue
            }

            if input[cursor...].hasPrefix(delimiter) {
                let delimEnd = input.index(cursor, offsetBy: delimiter.count)
                let prevChar: Character? = cursor > input.startIndex ? input[input.index(before: cursor)] : nil
                let nextChar: Character? = delimEnd < input.endIndex ? input[delimEnd] : nil
                let isPrevBlank = (cursor == afterOpen) || (prevChar?.isWhitespace ?? true)
                let isNextBlank = (nextChar == nil) || (nextChar?.isWhitespace ?? true)

                if !sawNonDelimContent || (isPrevBlank && !isNextBlank) {
                    nesting += 1
                    if stackExact {
                        let validOpener: Bool = {
                            guard !isNextBlank, !(delimiter == "**" && nextChar == "*") else { return false }
                            if delimiter == "__", let prevChar {
                                if (prevChar.isASCII && (prevChar.isLetter || prevChar.isNumber)) || prevChar == "_" {
                                    return false
                                }
                            }
                            return (prevChar?.isWhitespace ?? true) || prevChar == "(" || prevChar == "[" || prevChar == "{"
                        }()
                        if validOpener {
                            unmatchedOpeners.append(cursor)
                        } else {
                            stackExact = false
                        }
                    }
                    cursor = delimEnd
                    continue
                }

                // 若遇到 `***`（如 ***hello*** 或 **bold *italic***），且第 3 个星号后为空白或结尾，让给内层斜体匹配
                if delimiter == "**", nesting == 0, nextChar == "*" {
                    let afterThree = input.index(after: delimEnd)
                    let threeFollowedByNonWord = afterThree == input.endIndex
                        || (!input[afterThree].isLetter && !input[afterThree].isNumber && input[afterThree] != "*")
                    if threeFollowedByNonWord {
                        stackExact = false
                        cursor = input.index(after: cursor)
                        continue
                    }
                }

                // 词中下划线 foo__bar 属于纯文本，不触发关闭也不破坏开符号栈平衡
                if delimiter == "__",
                   let nextChar,
                   (nextChar.isASCII && (nextChar.isLetter || nextChar.isNumber)) || nextChar == "_" {
                    cursor = delimEnd
                    continue
                }

                if !isPrevBlank {
                    sawPotentialCloser = true
                    if nesting > 0 {
                        nesting -= 1
                        if stackExact && unmatchedOpeners.count > 1 {
                            unmatchedOpeners.removeLast()
                        } else {
                            stackExact = false
                        }
                        cursor = delimEnd
                        continue
                    }
                    return (cursor..<delimEnd, false, [])
                }

                // 忽略两侧均为空白的孤立 ` ** `
                cursor = delimEnd
                continue
            }

            if ch != delimChar {
                sawNonDelimContent = true
            }
            cursor = input.index(after: cursor)
        }

        let failedStarts = stackExact ? unmatchedOpeners : [openStart]
        return (nil, !sawPotentialCloser, failedStarts)
    }

    private static func findClosingItalicStar(
        in input: String,
        from afterOpen: String.Index,
        backtickDeadFrom: inout String.Index?
    ) -> (range: Range<String.Index>?, deadUntil: String.Index?) {
        var cursor = afterOpen
        while cursor < input.endIndex {
            let ch = input[cursor]
            if ch == "\n" {
                return (nil, cursor)
            }
            if ch == "\\" {
                let next = input.index(after: cursor)
                cursor = next < input.endIndex ? input.index(after: next) : next
                continue
            }
            if ch == "`" {
                if backtickDeadFrom.map({ cursor < $0 }) ?? true {
                    let afterTick = input.index(after: cursor)
                    if let closeTick = input[afterTick...].firstIndex(of: "`") {
                        cursor = input.index(after: closeTick)
                        continue
                    } else {
                        backtickDeadFrom = cursor
                    }
                }
            }
            if ch == "[", let link = matchMarkdownLink(in: input, from: cursor).match {
                cursor = link.nextIndex
                continue
            }
            if ch == "*" {
                let next = input.index(after: cursor)
                if next < input.endIndex, input[next] == "*" {
                    // 跳过内层 **...** 的成对双星号，避免提前截断外层斜体
                    cursor = input.index(after: next)
                    continue
                }
                let prevChar = input[input.index(before: cursor)]
                if !prevChar.isWhitespace {
                    return (cursor..<next, nil)
                }
            }
            cursor = input.index(after: cursor)
        }
        return (nil, input.endIndex)
    }

    private static func matchMarkdownLink(
        in input: String,
        from start: String.Index
    ) -> (
        match: (label: String, target: String, nextIndex: String.Index)?,
        failedUntil: String.Index?,
        lastCloseParen: String.Index?,
        scanStoppedAt: String.Index?
    ) {
        let afterBracket = input.index(after: start)
        guard let closeBracket = input[afterBracket...].firstIndex(of: "]") else {
            return (nil, nil, nil, nil)
        }
        let afterCloseBracket = input.index(after: closeBracket)
        guard afterCloseBracket < input.endIndex, input[afterCloseBracket] == "(" else {
            return (nil, closeBracket, nil, nil)
        }

        let targetStart = input.index(after: afterCloseBracket)
        var depth = 1
        var cursor = targetStart
        var lastCloseParen: String.Index?
        while cursor < input.endIndex {
            let c = input[cursor]
            if c == "(" {
                depth += 1
            } else if c == ")" {
                lastCloseParen = cursor
                depth -= 1
                if depth == 0 {
                    var label = String(input[afterBracket..<closeBracket])
                    if label.count >= 2, label.hasPrefix("`"), label.hasSuffix("`") {
                        let inner = String(label.dropFirst().dropLast())
                        if !inner.isEmpty, !inner.contains("`") {
                            label = inner
                        }
                    }
                    let rawTarget = String(input[targetStart..<cursor]).trimmingCharacters(in: .whitespaces)
                    let target = stripLineRangeFragment(rawTarget)
                    return ((label.isEmpty ? HostFileCategory.displayFileName(from: target) : label, target, input.index(after: cursor)), closeBracket, cursor, nil)
                }
            } else if c == "\n" {
                let failUntil = (lastCloseParen == nil) ? cursor : closeBracket
                return (nil, failUntil, lastCloseParen, cursor)
            }
            cursor = input.index(after: cursor)
        }
        let failUntil = (lastCloseParen == nil) ? input.endIndex : closeBracket
        return (nil, failUntil, lastCloseParen, input.endIndex)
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
        for item in items {
            if case .text(let s) = item, case .text(let prev)? = merged.last {
                merged[merged.count - 1] = .text(prev + s)
            } else {
                merged.append(item)
            }
        }
        return merged
    }
}

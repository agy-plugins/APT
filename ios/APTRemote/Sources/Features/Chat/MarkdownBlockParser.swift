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

public enum MarkdownBlockParser {
    public static func parse(_ markdown: String) -> [MarkdownBlock] {
        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        return parseLines(lines)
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

    public static let maxInlineRecursionDepth = 4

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

    private static func parseLines(_ lines: [String]) -> [MarkdownBlock] {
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
                blocks.append(.blockquote(blocks: parseLines(quoteLines)))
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
            if ch == "`" {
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
                }
            }

            // 3. Markdown link [label](target)
            if ch == "[", let parsedLink = matchMarkdownLink(in: input, from: idx) {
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
            }

            // 4. Bold **...** or __...__ (受 maxInlineRecursionDepth 限制防止深层畸形嵌套)
            if depth < maxInlineRecursionDepth,
               (ch == "*" || ch == "_"),
               let second = input.index(idx, offsetBy: 1, limitedBy: input.endIndex),
               second < input.endIndex,
               input[second] == ch {
                let delimiter = String(repeating: ch, count: 2)
                let afterOpen = input.index(after: second)
                if afterOpen < input.endIndex,
                   let range = findClosingEmphasisDelimiter(delimiter, in: input, from: afterOpen) {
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

            // 5. Strikethrough ~~...~~
            if depth < maxInlineRecursionDepth,
               ch == "~",
               let second = input.index(idx, offsetBy: 1, limitedBy: input.endIndex),
               second < input.endIndex,
               input[second] == "~" {
                let afterOpen = input.index(after: second)
                if afterOpen < input.endIndex,
                   let range = findClosingEmphasisDelimiter("~~", in: input, from: afterOpen) {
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

            // 6. Italic *...*
            if depth < maxInlineRecursionDepth, ch == "*" {
                let afterOpen = input.index(after: idx)
                if afterOpen < input.endIndex,
                   input[afterOpen] != " ",
                   input[afterOpen] != "*",
                   let range = findClosingItalicStar(in: input, from: afterOpen) {
                    let inner = String(input[afterOpen..<range.lowerBound])
                    if !inner.isEmpty && !inner.contains("\n") {
                        flushBuffer()
                        let parsedChildren = parseInlines(inner, depth: depth + 1)
                        result.append(.italic(parsedChildren.isEmpty ? [.text(inner)] : parsedChildren))
                        idx = range.upperBound
                        continue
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
        from afterOpen: String.Index
    ) -> Range<String.Index>? {
        var cursor = afterOpen
        var nesting = 0
        var sawNonDelimContent = false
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
                let afterTick = input.index(after: cursor)
                if let closeTick = input[afterTick...].firstIndex(of: "`") {
                    cursor = input.index(after: closeTick)
                    continue
                }
            }
            if ch == "[", let link = matchMarkdownLink(in: input, from: cursor) {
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
                    cursor = delimEnd
                    continue
                }

                // 若遇到 `***`（如 ***hello*** 或 **bold *italic***），且第 3 个星号后为空白或结尾，让给内层斜体匹配
                if delimiter == "**", nesting == 0, nextChar == "*" {
                    let afterThree = input.index(after: delimEnd)
                    let threeFollowedByNonWord = afterThree == input.endIndex
                        || (!input[afterThree].isLetter && !input[afterThree].isNumber && input[afterThree] != "*")
                    if threeFollowedByNonWord {
                        cursor = input.index(after: cursor)
                        continue
                    }
                }

                if !isPrevBlank {
                    if nesting > 0 {
                        nesting -= 1
                        cursor = delimEnd
                        continue
                    }
                    return cursor..<delimEnd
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

        return nil
    }

    private static func findClosingItalicStar(
        in input: String,
        from afterOpen: String.Index
    ) -> Range<String.Index>? {
        var cursor = afterOpen
        while cursor < input.endIndex {
            let ch = input[cursor]
            if ch == "\n" { return nil }
            if ch == "\\" {
                let next = input.index(after: cursor)
                cursor = next < input.endIndex ? input.index(after: next) : next
                continue
            }
            if ch == "`" {
                let afterTick = input.index(after: cursor)
                if let closeTick = input[afterTick...].firstIndex(of: "`") {
                    cursor = input.index(after: closeTick)
                    continue
                }
            }
            if ch == "[", let link = matchMarkdownLink(in: input, from: cursor) {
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
                    return cursor..<next
                }
            }
            cursor = input.index(after: cursor)
        }
        return nil
    }

    private static func matchMarkdownLink(
        in input: String,
        from start: String.Index
    ) -> (label: String, target: String, nextIndex: String.Index)? {
        let afterBracket = input.index(after: start)
        guard let closeBracket = input[afterBracket...].firstIndex(of: "]") else { return nil }
        let afterCloseBracket = input.index(after: closeBracket)
        guard afterCloseBracket < input.endIndex, input[afterCloseBracket] == "(" else { return nil }

        let targetStart = input.index(after: afterCloseBracket)
        var depth = 1
        var cursor = targetStart
        while cursor < input.endIndex {
            let c = input[cursor]
            if c == "(" {
                depth += 1
            } else if c == ")" {
                depth -= 1
                if depth == 0 {
                    let label = String(input[afterBracket..<closeBracket])
                    let rawTarget = String(input[targetStart..<cursor]).trimmingCharacters(in: .whitespaces)
                    let target = stripLineRangeFragment(rawTarget)
                    return (label.isEmpty ? HostFileCategory.displayFileName(from: target) : label, target, input.index(after: cursor))
                }
            } else if c == "\n" {
                return nil
            }
            cursor = input.index(after: cursor)
        }
        return nil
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
        // Trim trailing punctuation like .,;:) if unbalanced
        var end = cursor
        while end > start {
            let prev = input.index(before: end)
            let last = input[prev]
            if last == "." || last == "," || last == ";" || last == ":" || last == ")" {
                if last == ")" {
                    let sub = input[start..<end]
                    let openCount = sub.filter { $0 == "(" }.count
                    let closeCount = sub.filter { $0 == ")" }.count
                    if closeCount <= openCount { break }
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

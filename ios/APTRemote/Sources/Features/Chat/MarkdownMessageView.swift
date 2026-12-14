import SwiftUI
import UIKit

@MainActor
public struct MarkdownMessageView: View {
    @Environment(\.aptTheme) private var theme

    public let markdown: String
    public let onOpenFile: (String, String, HostFileCategory) -> Void
    public let onOpenThread: (String) -> Void
    public let onOpenWebURL: (URL) -> Void

    public init(
        markdown: String,
        onOpenFile: @escaping (String, String, HostFileCategory) -> Void = { _, _, _ in },
        onOpenThread: @escaping (String) -> Void = { _ in },
        onOpenWebURL: @escaping (URL) -> Void = { _ in }
    ) {
        self.markdown = markdown
        self.onOpenFile = onOpenFile
        self.onOpenThread = onOpenThread
        self.onOpenWebURL = onOpenWebURL
    }

    public var body: some View {
        let blocks = MarkdownBlockParser.parse(markdown)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                renderBlock(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func renderBlock(_ block: MarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let inlines):
            inlineView(inlines, fontSize: headingSize(level), weight: .bold)
                .padding(.top, level <= 2 ? 4 : 2)

        case .paragraph(let inlines):
            inlineView(inlines, fontSize: 15, weight: .regular)

        case .bulletList(let items):
            VStack(alignment: .leading, spacing: 7) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 8) {
                        Text(item.level == 0 ? "•" : "◦")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(item.level == 0 ? theme.textPrimary : theme.textSecondary)
                            .frame(width: 12, alignment: .center)
                            .padding(.top, 0.5)

                        inlineView(item.inlines, fontSize: 14.5, weight: .regular)
                    }
                    .padding(.leading, item.level > 0 ? 18 : 2)
                }
            }

        case .orderedList(let items):
            VStack(alignment: .leading, spacing: 7) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 7) {
                        Text("\(item.number).")
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .foregroundStyle(theme.textSecondary)
                            .frame(minWidth: 18, alignment: .trailing)

                        inlineView(item.inlines, fontSize: 14.5, weight: .regular)
                    }
                    .padding(.leading, item.level > 0 ? 18 : 2)
                }
            }

        case .codeBlock(let language, let code):
            MarkdownCodeBlockView(language: language, code: code)

        case .blockquote(let inner):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(theme.accent.opacity(0.65))
                    .frame(width: 3)

                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(inner.enumerated()), id: \.offset) { _, sub in
                        renderQuoteSubblock(sub)
                    }
                }
            }
            .padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(theme.elevated.opacity(0.75))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(theme.border, lineWidth: 0.75)
            )

        case .table(let headers, let alignments, let rows):
            MarkdownTableView(
                headers: headers,
                alignments: alignments,
                rows: rows,
                onOpenFile: onOpenFile,
                onOpenThread: onOpenThread,
                onOpenWebURL: onOpenWebURL
            )

        case .divider:
            Divider()
                .background(theme.border)
                .padding(.vertical, 2)
        }
    }

    @ViewBuilder
    private func renderQuoteSubblock(_ block: MarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let inlines):
            inlineView(inlines, fontSize: headingSize(level), weight: .bold)
        case .paragraph(let inlines):
            inlineView(inlines, fontSize: 13.5, weight: .regular)
        case .bulletList(let items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 6) {
                        Text(item.level == 0 ? "•" : "◦")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                        inlineView(item.inlines, fontSize: 13.5, weight: .regular)
                    }
                    .padding(.leading, item.level > 0 ? 14 : 0)
                }
            }
        case .codeBlock(let language, let code):
            MarkdownCodeBlockView(language: language, code: code)
        case .divider:
            Divider().background(theme.border)
        default:
            EmptyView()
        }
    }

    private func headingSize(_ level: Int) -> CGFloat {
        switch level {
        case 1: return 19
        case 2: return 17
        case 3: return 15.5
        default: return 14.5
        }
    }

    @ViewBuilder
    private func inlineView(_ inlines: [MarkdownInline], fontSize: CGFloat, weight: Font.Weight) -> some View {
        let hasPills = inlines.contains { $0.isInteractivePill }
        if !hasPills {
            Text(buildAttributedString(inlines: inlines, fontSize: fontSize, baseWeight: weight))
                .foregroundStyle(theme.textPrimary)
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        } else {
            let tokens = tokenizeForFlow(inlines)
            InlineWrapFlowLayout(horizontalSpacing: 2, verticalSpacing: 4) {
                ForEach(Array(tokens.enumerated()), id: \.offset) { _, token in
                    renderFlowToken(token, fontSize: fontSize, baseWeight: weight)
                }
            }
        }
    }

    private enum InlineFlowToken {
        case text(String, bold: Bool, italic: Bool, strike: Bool)
        case code(String)
        case fileChip(label: String, uri: String, category: HostFileCategory)
        case conversationChip(label: String, target: String)
        case threadRefChip(threadId: String)
        case link(label: String, url: String)
    }

    private func tokenizeForFlow(_ inlines: [MarkdownInline]) -> [InlineFlowToken] {
        var out: [InlineFlowToken] = []
        for inline in inlines {
            switch inline {
            case .text(let s):
                for part in splitTextForWrapping(s) {
                    out.append(.text(part, bold: false, italic: false, strike: false))
                }
            case .bold(let s):
                for part in splitTextForWrapping(s) {
                    out.append(.text(part, bold: true, italic: false, strike: false))
                }
            case .italic(let s):
                for part in splitTextForWrapping(s) {
                    out.append(.text(part, bold: false, italic: true, strike: false))
                }
            case .strikethrough(let s):
                for part in splitTextForWrapping(s) {
                    out.append(.text(part, bold: false, italic: false, strike: true))
                }
            case .code(let s):
                out.append(.code(s))
            case .fileChip(let label, let uri, let category):
                out.append(.fileChip(label: label, uri: uri, category: category))
            case .conversationChip(let label, let target):
                out.append(.conversationChip(label: label, target: target))
            case .threadRefChip(let tid):
                out.append(.threadRefChip(threadId: tid))
            case .link(let label, let url):
                out.append(.link(label: label, url: url))
            }
        }
        return out
    }

    private func splitTextForWrapping(_ input: String) -> [String] {
        var chunks: [String] = []
        var current = ""
        for ch in input {
            if ch == "\n" {
                if !current.isEmpty {
                    chunks.append(current)
                    current = ""
                }
                continue
            }
            if ch.isWhitespace {
                current.append(ch)
                chunks.append(current)
                current = ""
            } else if isCJKScalar(ch) {
                if !current.isEmpty {
                    chunks.append(current)
                    current = ""
                }
                chunks.append(String(ch))
            } else {
                current.append(ch)
            }
        }
        if !current.isEmpty {
            chunks.append(current)
        }
        return chunks
    }

    private func isCJKScalar(_ ch: Character) -> Bool {
        for scalar in ch.unicodeScalars {
            let v = scalar.value
            if (0x4E00...0x9FFF).contains(v) || (0x3000...0x303F).contains(v) || (0xFF00...0xFFEF).contains(v) {
                return true
            }
        }
        return false
    }

    @ViewBuilder
    private func renderFlowToken(_ token: InlineFlowToken, fontSize: CGFloat, baseWeight: Font.Weight) -> some View {
        switch token {
        case .text(let s, let bold, let italic, let strike):
            Text(s)
                .font(.system(size: fontSize, weight: bold ? .semibold : baseWeight))
                .italic(italic)
                .strikethrough(strike)
                .foregroundStyle(theme.textPrimary)

        case .code(let code):
            Text(code)
                .font(.system(size: max(12, fontSize - 2), weight: .medium, design: .monospaced))
                .foregroundStyle(theme.textPrimary)
                .padding(.horizontal, 5)
                .padding(.vertical, 1.5)
                .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(theme.elevated))

        case .fileChip(let label, let uri, let category):
            Button {
                onOpenFile(uri, label, category)
            } label: {
                HStack(spacing: 4) {
                    if let badge = category.shortBadgeText {
                        Text(badge)
                            .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                    } else {
                        Image(systemName: category.systemImage)
                            .font(.system(size: 11, weight: .semibold))
                    }
                    Text(label)
                        .font(.system(size: max(12.5, fontSize - 1), weight: .semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(category.pillForeground(isDark: theme.isDark))
                .padding(.horizontal, 7)
                .padding(.vertical, 2.5)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(category.pillBackground(isDark: theme.isDark))
                )
            }
            .buttonStyle(.plain)

        case .conversationChip(let label, let target):
            threadCapsuleButton(label: label, target: target, fontSize: fontSize)

        case .threadRefChip(let threadId):
            threadCapsuleButton(label: threadId, target: threadId, fontSize: fontSize)

        case .link(let label, let urlStr):
            Button {
                if let url = URL(string: urlStr) {
                    onOpenWebURL(url)
                }
            } label: {
                HStack(spacing: 3) {
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 10, weight: .bold))
                    Text(label)
                        .font(.system(size: max(12.5, fontSize - 1), weight: .medium))
                        .lineLimit(1)
                }
                .foregroundStyle(theme.accent)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(theme.accentSoft)
                )
            }
            .buttonStyle(.plain)
        }
    }

    private func threadCapsuleButton(label: String, target: String, fontSize: CGFloat) -> some View {
        let fg = theme.isDark ? Color(hex: 0xFBBF24) : Color(hex: 0xB45309)
        let bg = fg.opacity(theme.isDark ? 0.16 : 0.12)
        return Button {
            onOpenThread(target)
        } label: {
            HStack(spacing: 3.5) {
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 10.5, weight: .bold))
                Text(label)
                    .font(.system(size: max(12.5, fontSize - 1), weight: .semibold, design: .monospaced))
                    .lineLimit(1)
            }
            .foregroundStyle(fg)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(bg)
            )
        }
        .buttonStyle(.plain)
    }

    private func buildAttributedString(
        inlines: [MarkdownInline],
        fontSize: CGFloat,
        baseWeight: Font.Weight
    ) -> AttributedString {
        var combined = AttributedString()
        for inline in inlines {
            switch inline {
            case .text(let s):
                var part = AttributedString(s)
                part.font = .system(size: fontSize, weight: baseWeight)
                combined += part
            case .bold(let s):
                var part = AttributedString(s)
                part.font = .system(size: fontSize, weight: .semibold)
                combined += part
            case .italic(let s):
                var part = AttributedString(s)
                part.font = .system(size: fontSize, weight: baseWeight).italic()
                combined += part
            case .strikethrough(let s):
                var part = AttributedString(s)
                part.font = .system(size: fontSize, weight: baseWeight)
                part.strikethroughStyle = .single
                combined += part
            case .code(let code):
                var part = AttributedString(" \(code) ")
                part.font = .system(size: max(12, fontSize - 2), weight: .medium, design: .monospaced)
                part.backgroundColor = theme.elevated
                combined += part
            default:
                break
            }
        }
        return combined
    }
}

private struct MarkdownCodeBlockView: View {
    @Environment(\.aptTheme) private var theme

    let language: String?
    let code: String

    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text((language?.isEmpty == false) ? (language ?? "code") : "code")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(theme.textMuted)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 10.5))
                        Text(copied ? "已复制" : "复制")
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(copied ? theme.ok : theme.textSecondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(theme.elevated)

            Divider().background(theme.border)

            ScrollView(.horizontal, showsIndicators: true) {
                Text(code)
                    .font(.system(size: 12.5, design: .monospaced))
                    .foregroundStyle(theme.textPrimary)
                    .textSelection(.enabled)
                    .padding(11)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(theme.card)
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(theme.border, lineWidth: 1)
        )
    }
}

private struct MarkdownTableView: View {
    @Environment(\.aptTheme) private var theme

    let headers: [[MarkdownInline]]
    let alignments: [MarkdownTableAlignment]
    let rows: [[[MarkdownInline]]]
    let onOpenFile: (String, String, HostFileCategory) -> Void
    let onOpenThread: (String) -> Void
    let onOpenWebURL: (URL) -> Void

    private var columnCount: Int {
        max(headers.count, rows.map(\.count).max() ?? 0)
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                // Header row
                HStack(spacing: 0) {
                    ForEach(0..<columnCount, id: \.self) { col in
                        let cellInlines = col < headers.count ? headers[col] : []
                        cellText(cellInlines, isHeader: true)
                            .frame(minWidth: 92, maxWidth: 220, alignment: frameAlignment(col))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                    }
                }
                .background(theme.elevated)

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    Divider().background(theme.border)
                    HStack(spacing: 0) {
                        ForEach(0..<columnCount, id: \.self) { col in
                            let cellInlines = col < row.count ? row[col] : []
                            cellText(cellInlines, isHeader: false)
                                .frame(minWidth: 92, maxWidth: 220, alignment: frameAlignment(col))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                        }
                    }
                    .background(rowIdx % 2 == 1 ? theme.elevated.opacity(0.35) : theme.card)
                }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(theme.border, lineWidth: 1)
        )
    }

    private func frameAlignment(_ col: Int) -> Alignment {
        guard col < alignments.count else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func cellText(_ inlines: [MarkdownInline], isHeader: Bool) -> some View {
        let label = inlines.map { inline -> String in
            switch inline {
            case .text(let s), .bold(let s), .italic(let s), .strikethrough(let s), .code(let s):
                return s
            case .fileChip(let l, _, _), .conversationChip(let l, _), .link(let l, _):
                return l
            case .threadRefChip(let tid):
                return tid
            }
        }.joined()
        return Text(label)
            .font(.system(size: 12.5, weight: isHeader ? .semibold : .regular))
            .foregroundStyle(theme.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
    }
}

private struct InlineWrapFlowLayout: Layout {
    let horizontalSpacing: CGFloat
    let verticalSpacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var totalWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > 0 && currentX + size.width > maxWidth {
                totalWidth = max(totalWidth, currentX)
                currentX = 0
                currentY += lineHeight + verticalSpacing
                lineHeight = 0
            }
            currentX += size.width + horizontalSpacing
            lineHeight = max(lineHeight, size.height)
        }
        totalWidth = max(totalWidth, currentX)
        return CGSize(width: proposal.width ?? totalWidth, height: currentY + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0
        var lineItems: [(subview: LayoutSubview, size: CGSize, x: CGFloat)] = []

        func flushLine() {
            for item in lineItems {
                let yOffset = (lineHeight - item.size.height) / 2.0
                item.subview.place(
                    at: CGPoint(x: item.x, y: currentY + yOffset),
                    proposal: ProposedViewSize(item.size)
                )
            }
            lineItems.removeAll()
        }

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > bounds.minX && currentX + size.width > bounds.maxX {
                flushLine()
                currentX = bounds.minX
                currentY += lineHeight + verticalSpacing
                lineHeight = 0
            }
            lineItems.append((subview, size, currentX))
            currentX += size.width + horizontalSpacing
            lineHeight = max(lineHeight, size.height)
        }
        flushLine()
    }
}

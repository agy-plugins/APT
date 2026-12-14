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
            APTHairlineDivider()
                .padding(.vertical, 3)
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
            APTHairlineDivider()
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
    private func inlineView(
        _ inlines: [MarkdownInline],
        fontSize: CGFloat,
        weight: Font.Weight,
        fillWidth: Bool = true
    ) -> some View {
        MarkdownRichTextView(
            inlines: inlines,
            fontSize: fontSize,
            baseWeight: weight == .bold ? .bold : (weight == .semibold ? .semibold : .regular),
            theme: theme,
            maxPreferredWidth: nil,
            fillWidth: fillWidth,
            onOpenFile: onOpenFile,
            onOpenThread: onOpenThread,
            onOpenWebURL: onOpenWebURL
        )
        .frame(maxWidth: fillWidth ? .infinity : nil, alignment: .leading)
    }
}

enum MarkdownRichAction: Sendable {
    case file(uri: String, label: String, category: HostFileCategory)
    case thread(target: String)
    case web(url: URL)
}

struct MarkdownInlineStyleContext: Sendable, Equatable {
    var isBold: Bool = false
    var isItalic: Bool = false
    var isStrike: Bool = false
}

@MainActor
enum MarkdownAttributedBuilder {
    static func build(
        inlines: [MarkdownInline],
        fontSize: CGFloat,
        baseWeight: UIFont.Weight,
        theme: APTThemePalette
    ) -> (attributedString: NSAttributedString, actions: [Int: MarkdownRichAction]) {
        let result = NSMutableAttributedString()
        var actions: [Int: MarkdownRichAction] = [:]
        var nextActionIndex = 0

        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 4.5
        paragraph.lineBreakMode = .byWordWrapping
        paragraph.lineBreakStrategy = .standard

        let baseFont = UIFont.systemFont(ofSize: fontSize, weight: baseWeight)
        let primaryColor = UIColor(theme.textPrimary)
        let elevatedBg = UIColor(theme.elevated)

        func resolvedFont(size: CGFloat, defaultWeight: UIFont.Weight, monospaced: Bool, style: MarkdownInlineStyleContext) -> UIFont {
            let effectiveWeight: UIFont.Weight = style.isBold ? .bold : defaultWeight
            let base = monospaced
                ? UIFont.monospacedSystemFont(ofSize: size, weight: effectiveWeight)
                : UIFont.systemFont(ofSize: size, weight: effectiveWeight)
            if style.isItalic {
                var traits = base.fontDescriptor.symbolicTraits
                traits.insert(.traitItalic)
                if style.isBold {
                    traits.insert(.traitBold)
                }
                if let desc = base.fontDescriptor.withSymbolicTraits(traits) {
                    return UIFont(descriptor: desc, size: size)
                }
            }
            return base
        }

        func registerAction(_ action: MarkdownRichAction) -> URL? {
            let idx = nextActionIndex
            nextActionIndex += 1
            actions[idx] = action
            return URL(string: "apt-inline://action/\(idx)")
        }

        func appendPlain(_ text: String, style: MarkdownInlineStyleContext) {
            guard !text.isEmpty else { return }
            let font = resolvedFont(size: fontSize, defaultWeight: baseWeight, monospaced: false, style: style)
            var attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: primaryColor,
                .paragraphStyle: paragraph,
            ]
            if style.isStrike {
                attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
            }
            result.append(NSAttributedString(string: text, attributes: attrs))
        }

        func appendPill(
            badgeText: String?,
            symbolName: String,
            label: String,
            fgColor: UIColor,
            bgColor: UIColor?,
            monospaced: Bool,
            style: MarkdownInlineStyleContext,
            actionURL: URL?
        ) {
            if !result.string.isEmpty {
                let last = result.string.last
                if last == "\u{202F}" || last == "]" || last == ")" {
                    result.append(NSAttributedString(string: "\u{2009}", attributes: [
                        .font: baseFont,
                        .paragraphStyle: paragraph,
                    ]))
                }
            }

            let pillFontSize = max(12.5, fontSize - 0.5)
            let pillFont = resolvedFont(size: pillFontSize, defaultWeight: .semibold, monospaced: monospaced, style: style)

            var pillAttrs: [NSAttributedString.Key: Any] = [
                .font: pillFont,
                .foregroundColor: fgColor,
                .paragraphStyle: paragraph,
            ]
            if let bgColor {
                pillAttrs[.backgroundColor] = bgColor
            }
            if style.isStrike {
                pillAttrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
            }
            if let actionURL {
                pillAttrs[.link] = actionURL
            }

            if let badgeImage = makeInlineBadgeImage(
                badgeText: badgeText,
                symbolName: symbolName,
                color: fgColor,
                fontSize: fontSize,
                capHeight: pillFont.capHeight
            ) {
                let attachment = NSTextAttachment()
                attachment.image = badgeImage
                let yOffset = (pillFont.capHeight - badgeImage.size.height) * 0.5 - 0.5
                attachment.bounds = CGRect(
                    x: 0,
                    y: yOffset,
                    width: badgeImage.size.width,
                    height: badgeImage.size.height
                )
                let iconRun = NSMutableAttributedString(attachment: attachment)
                iconRun.addAttributes(pillAttrs, range: NSRange(location: 0, length: iconRun.length))
                result.append(iconRun)
                // 使用不换行窄空格 \u{202F} + \u{2060} 严防行尾将图标与文件名拆断
                result.append(NSAttributedString(string: "\u{202F}\u{2060}", attributes: pillAttrs))
            }

            let safeLabel = label.replacingOccurrences(of: " ", with: "\u{00A0}")
            result.append(NSAttributedString(string: safeLabel, attributes: pillAttrs))
        }

        func appendInlines(_ items: [MarkdownInline], style: MarkdownInlineStyleContext) {
            for inline in items {
                switch inline {
                case .text(let s):
                    appendPlain(s, style: style)

                case .bold(let children):
                    var childStyle = style
                    childStyle.isBold = true
                    appendInlines(children, style: childStyle)

                case .italic(let children):
                    var childStyle = style
                    childStyle.isItalic = true
                    appendInlines(children, style: childStyle)

                case .strikethrough(let children):
                    var childStyle = style
                    childStyle.isStrike = true
                    appendInlines(children, style: childStyle)

                case .code(let s):
                    let codeFont = resolvedFont(
                        size: max(12.0, fontSize - 1.5),
                        defaultWeight: .medium,
                        monospaced: true,
                        style: style
                    )
                    var attrs: [NSAttributedString.Key: Any] = [
                        .font: codeFont,
                        .foregroundColor: primaryColor,
                        .backgroundColor: elevatedBg.withAlphaComponent(0.75),
                        .paragraphStyle: paragraph,
                    ]
                    if style.isStrike {
                        attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                    }
                    result.append(NSAttributedString(string: "\u{202F}\(s)\u{202F}", attributes: attrs))

                case .fileChip(let label, let uri, let category):
                    let fg = UIColor(category.pillForeground(isDark: theme.isDark))
                    let actionURL = registerAction(.file(uri: uri, label: label, category: category))
                    appendPill(
                        badgeText: category.shortBadgeText,
                        symbolName: category.systemImage,
                        label: label,
                        fgColor: fg,
                        bgColor: nil,
                        monospaced: false,
                        style: style,
                        actionURL: actionURL
                    )

                case .conversationChip(let label, let target):
                    let fgColor = UIColor(theme.isDark ? Color(hex: 0xFBBF24) : Color(hex: 0xB45309))
                    let actionURL = registerAction(.thread(target: target))
                    appendPill(
                        badgeText: nil,
                        symbolName: "arrow.up.right",
                        label: label,
                        fgColor: fgColor,
                        bgColor: nil,
                        monospaced: true,
                        style: style,
                        actionURL: actionURL
                    )

                case .threadRefChip(let threadId):
                    let fgColor = UIColor(theme.isDark ? Color(hex: 0xFBBF24) : Color(hex: 0xB45309))
                    let actionURL = registerAction(.thread(target: threadId))
                    appendPill(
                        badgeText: nil,
                        symbolName: "arrow.up.right",
                        label: threadId,
                        fgColor: fgColor,
                        bgColor: nil,
                        monospaced: true,
                        style: style,
                        actionURL: actionURL
                    )

                case .link(let label, let urlStr):
                    if let parsed = URL(string: urlStr),
                       let scheme = parsed.scheme?.lowercased(),
                       scheme == "http" || scheme == "https" {
                        let fgColor = UIColor(theme.accent)
                        let actionURL = registerAction(.web(url: parsed))
                        appendPill(
                            badgeText: nil,
                            symbolName: "arrow.up.right",
                            label: label,
                            fgColor: fgColor,
                            bgColor: nil,
                            monospaced: false,
                            style: style,
                            actionURL: actionURL
                        )
                    } else {
                        appendPlain(label, style: style)
                    }
                }
            }
        }

        let initialStyle = MarkdownInlineStyleContext(
            isBold: baseWeight == .bold || baseWeight == .heavy || baseWeight == .black,
            isItalic: false,
            isStrike: false
        )
        appendInlines(inlines, style: initialStyle)

        return (result, actions)
    }

    private static func makeInlineBadgeImage(
        badgeText: String?,
        symbolName: String,
        color: UIColor,
        fontSize: CGFloat,
        capHeight: CGFloat
    ) -> UIImage? {
        if let badgeText, !badgeText.isEmpty {
            let badgeFont = UIFont.monospacedSystemFont(ofSize: max(9.5, fontSize * 0.68), weight: .bold)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: badgeFont,
                .foregroundColor: color,
            ]
            let measured = (badgeText as NSString).size(withAttributes: attrs)
            let canvasSize = CGSize(width: ceil(measured.width) + 2, height: max(ceil(measured.height), ceil(capHeight) + 2))
            let renderer = UIGraphicsImageRenderer(size: canvasSize)
            return renderer.image { _ in
                let y = (canvasSize.height - measured.height) * 0.5
                (badgeText as NSString).draw(at: CGPoint(x: 1, y: y), withAttributes: attrs)
            }
        }

        let cfg = UIImage.SymbolConfiguration(pointSize: max(10.5, fontSize * 0.78), weight: .semibold)
        return UIImage(systemName: symbolName, withConfiguration: cfg)?
            .withTintColor(color, renderingMode: .alwaysOriginal)
    }
}

@MainActor
private struct MarkdownRichTextView: UIViewRepresentable {
    let inlines: [MarkdownInline]
    let fontSize: CGFloat
    let baseWeight: UIFont.Weight
    let theme: APTThemePalette
    let maxPreferredWidth: CGFloat?
    let fillWidth: Bool
    let onOpenFile: (String, String, HostFileCategory) -> Void
    let onOpenThread: (String) -> Void
    let onOpenWebURL: (URL) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> UITextView {
        let tv = UITextView()
        tv.backgroundColor = .clear
        tv.isOpaque = false
        tv.isEditable = false
        tv.isScrollEnabled = false
        tv.isSelectable = true
        tv.dataDetectorTypes = []
        tv.linkTextAttributes = [:]
        tv.textContainerInset = UIEdgeInsets(top: 1, left: 0, bottom: 1, right: 0)
        tv.textContainer.lineFragmentPadding = 0
        tv.textContainer.lineBreakMode = .byWordWrapping
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        tv.setContentHuggingPriority(.required, for: .vertical)
        tv.delegate = context.coordinator
        return tv
    }

    func updateUIView(_ uiView: UITextView, context: Context) {
        context.coordinator.onOpenFile = onOpenFile
        context.coordinator.onOpenThread = onOpenThread
        context.coordinator.onOpenWebURL = onOpenWebURL

        let signature = "\(fontSize)::\(baseWeight.rawValue)::\(theme.isDark)::\(theme.textPrimaryHex)::\(theme.accentHex)::\(inlinesKey)"
        if context.coordinator.lastSignature != signature {
            let built = MarkdownAttributedBuilder.build(
                inlines: inlines,
                fontSize: fontSize,
                baseWeight: baseWeight,
                theme: theme
            )
            context.coordinator.actions = built.actions
            context.coordinator.lastSignature = signature
            uiView.attributedText = built.attributedString
            uiView.invalidateIntrinsicContentSize()
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard !inlines.isEmpty else {
            return CGSize(width: 0, height: 0)
        }

        let minLineHeight = fontSize + 4
        if let proposedWidth = proposal.width {
            if !proposedWidth.isFinite {
                // `.infinity` 最大宽探测：不锁死 360，仅受可选 maxPreferredWidth 约束
                let intrinsic = uiView.sizeThatFits(
                    CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
                )
                let targetWidth = maxPreferredWidth.map { min(ceil(intrinsic.width), $0) } ?? max(ceil(intrinsic.width), 24)
                let measured = uiView.sizeThatFits(
                    CGSize(width: targetWidth, height: CGFloat.greatestFiniteMagnitude)
                )
                let widthOut = fillWidth ? max(targetWidth, ceil(measured.width)) : ceil(measured.width)
                return CGSize(width: max(widthOut, 1), height: max(ceil(measured.height), minLineHeight))
            }

            if proposedWidth <= 0 {
                // `0` 最小宽探测：允许在窄列与缩进 HStack 中充分收缩折行
                let minProbeWidth = maxPreferredWidth.map { min(44, $0) } ?? 44
                let measured = uiView.sizeThatFits(
                    CGSize(width: minProbeWidth, height: CGFloat.greatestFiniteMagnitude)
                )
                return CGSize(width: minProbeWidth, height: max(ceil(measured.height), minLineHeight))
            }

            let targetWidth = maxPreferredWidth.map { min(proposedWidth, $0) } ?? proposedWidth
            let measured = uiView.sizeThatFits(
                CGSize(width: targetWidth, height: CGFloat.greatestFiniteMagnitude)
            )
            let finalWidth = fillWidth ? targetWidth : min(targetWidth, max(1, ceil(measured.width)))
            return CGSize(width: finalWidth, height: max(ceil(measured.height), minLineHeight))
        }

        // `nil` 理想宽探测
        let intrinsic = uiView.sizeThatFits(
            CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        )
        let idealWidth = maxPreferredWidth.map { min(ceil(intrinsic.width), $0) } ?? max(ceil(intrinsic.width), 24)
        let measured = uiView.sizeThatFits(
            CGSize(width: idealWidth, height: CGFloat.greatestFiniteMagnitude)
        )
        return CGSize(width: max(ceil(measured.width), 1), height: max(ceil(measured.height), minLineHeight))
    }

    private var inlinesKey: String {
        Self.makeInlinesKey(inlines)
    }

    private static func makeInlinesKey(_ items: [MarkdownInline]) -> String {
        items.map { item -> String in
            switch item {
            case .text(let s): return "t:\(s)"
            case .bold(let children): return "b:[\(makeInlinesKey(children))]"
            case .italic(let children): return "i:[\(makeInlinesKey(children))]"
            case .strikethrough(let children): return "s:[\(makeInlinesKey(children))]"
            case .code(let s): return "c:\(s)"
            case .fileChip(let l, let u, let cat): return "f:\(l)|\(u)|\(cat.rawValue)"
            case .conversationChip(let l, let t): return "v:\(l)|\(t)"
            case .threadRefChip(let tid): return "r:\(tid)"
            case .link(let l, let u): return "l:\(l)|\(u)"
            }
        }.joined(separator: "\u{1F}")
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var actions: [Int: MarkdownRichAction] = [:]
        var lastSignature: String = ""
        var onOpenFile: (String, String, HostFileCategory) -> Void = { _, _, _ in }
        var onOpenThread: (String) -> Void = { _ in }
        var onOpenWebURL: (URL) -> Void = { _ in }

        func textView(
            _ textView: UITextView,
            menuConfigurationFor textItem: UITextItem,
            defaultMenu: UIMenu
        ) -> UITextItem.MenuConfiguration? {
            if let url = extractLinkURL(from: textItem, in: textView),
               url.scheme?.lowercased() == "apt-inline" {
                return nil
            }
            return UITextItem.MenuConfiguration(menu: defaultMenu)
        }

        func textView(
            _ textView: UITextView,
            primaryActionFor textItem: UITextItem,
            defaultAction: UIAction
        ) -> UIAction? {
            guard let url = extractLinkURL(from: textItem, in: textView) else {
                return defaultAction
            }

            if url.scheme?.lowercased() == "apt-inline",
               url.host?.lowercased() == "action",
               let indexStr = url.pathComponents.last,
               let index = Int(indexStr),
               let action = actions[index] {
                return UIAction { [weak self] _ in
                    Task { @MainActor in
                        self?.dispatch(action)
                    }
                }
            }

            if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                return UIAction { [weak self] _ in
                    Task { @MainActor in
                        self?.onOpenWebURL(url)
                    }
                }
            }

            return UIAction { _ in }
        }

        private func extractLinkURL(from textItem: UITextItem, in textView: UITextView) -> URL? {
            switch textItem.content {
            case .link(let url):
                return url
            case .textAttachment:
                let loc = textItem.range.location
                if loc >= 0 && loc < textView.attributedText.length {
                    return textView.attributedText.attribute(.link, at: loc, effectiveRange: nil) as? URL
                }
                return nil
            default:
                return nil
            }
        }

        private func dispatch(_ action: MarkdownRichAction) {
            switch action {
            case .file(let uri, let label, let category):
                onOpenFile(uri, label, category)
            case .thread(let target):
                onOpenThread(target)
            case .web(let url):
                if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                    onOpenWebURL(url)
                }
            }
        }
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
                    .frame(minWidth: 44, minHeight: 44)
                    .padding(.horizontal, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 2)
            .background(theme.elevated)

            APTHairlineDivider()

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
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(0..<columnCount, id: \.self) { col in
                        let cellInlines = col < headers.count ? headers[col] : []
                        cellView(cellInlines, isHeader: true)
                            .frame(minWidth: 92, maxWidth: .infinity, alignment: frameAlignment(col))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                    }
                }
                .background(theme.elevated)

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    APTHairlineDivider()
                        .gridCellUnsizedAxes([.horizontal])
                    GridRow {
                        ForEach(0..<columnCount, id: \.self) { col in
                            let cellInlines = col < row.count ? row[col] : []
                            cellView(cellInlines, isHeader: false)
                                .frame(minWidth: 92, maxWidth: .infinity, alignment: frameAlignment(col))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                        }
                    }
                    .background(rowIdx % 2 == 1 ? theme.elevated.opacity(0.35) : theme.card)
                }
            }
            .background(theme.card)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(theme.border, lineWidth: 1)
            )
            .padding(0.5)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }

    private func frameAlignment(_ col: Int) -> Alignment {
        guard col < alignments.count else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func cellView(_ inlines: [MarkdownInline], isHeader: Bool) -> some View {
        MarkdownRichTextView(
            inlines: inlines,
            fontSize: 12.5,
            baseWeight: isHeader ? .semibold : .regular,
            theme: theme,
            maxPreferredWidth: 200,
            fillWidth: false,
            onOpenFile: onOpenFile,
            onOpenThread: onOpenThread,
            onOpenWebURL: onOpenWebURL
        )
    }
}

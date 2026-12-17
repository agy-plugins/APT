import SwiftUI

/// t3code x APT Style 1 极简线条容器：纯 1px 细边框，严禁使用厚左竖条
public struct APTSectionCard<Content: View>: View {
    @Environment(\.aptTheme) private var theme

    private let cornerRadius: CGFloat
    private let padding: CGFloat
    private let borderColorOverride: Color?
    private let backgroundOverride: Color?
    @ViewBuilder private let content: () -> Content

    public init(
        cornerRadius: CGFloat = 14,
        padding: CGFloat = 14,
        borderColor: Color? = nil,
        background: Color? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.cornerRadius = cornerRadius
        self.padding = padding
        self.borderColorOverride = borderColor
        self.backgroundOverride = background
        self.content = content
    }

    public var body: some View {
        content()
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(backgroundOverride ?? theme.card)
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(borderColorOverride ?? theme.border, lineWidth: 0.75)
            )
            .shadow(
                color: theme.isDark ? Color.clear : Color.black.opacity(0.035),
                radius: 10,
                x: 0,
                y: 3
            )
    }
}

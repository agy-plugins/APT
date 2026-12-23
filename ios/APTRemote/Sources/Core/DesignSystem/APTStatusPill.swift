import SwiftUI

public enum APTStatusTone: Sendable, Equatable {
    case neutral
    case accent
    case ok
    case warn
    case danger

    func foreground(in theme: APTThemePalette) -> Color {
        switch self {
        case .neutral: return theme.textSecondary
        case .accent: return theme.accent
        case .ok: return theme.ok
        case .warn: return theme.warn
        case .danger: return theme.danger
        }
    }

    func background(in theme: APTThemePalette) -> Color {
        switch self {
        case .neutral: return theme.elevated
        case .accent: return theme.accentSoft
        case .ok: return theme.okSoft
        case .warn: return theme.warnSoft
        case .danger: return theme.dangerSoft
        }
    }

    func borderColor(in theme: APTThemePalette) -> Color {
        switch self {
        case .neutral: return theme.border
        case .accent: return theme.accent.opacity(0.28)
        case .ok: return theme.ok.opacity(0.30)
        case .warn: return theme.warn.opacity(0.34)
        case .danger: return theme.danger.opacity(0.34)
        }
    }
}

public struct LivePulseDot: View {
    public let color: Color
    public let isAnimating: Bool
    public let size: CGFloat

    @State private var isExpanded = false

    public init(color: Color, isAnimating: Bool = true, size: CGFloat = 7) {
        self.color = color
        self.isAnimating = isAnimating
        self.size = size
    }

    public var body: some View {
        ZStack {
            if isAnimating {
                Circle()
                    .fill(color.opacity(0.35))
                    .frame(width: size * 1.9, height: size * 1.9)
                    .scaleEffect(isExpanded ? 1.15 : 0.75)
                    .opacity(isExpanded ? 0.15 : 0.55)
            }
            Circle()
                .fill(color)
                .frame(width: size, height: size)
        }
        .frame(width: size * 2, height: size * 2)
        .onAppear {
            guard isAnimating else { return }
            withAnimation(.easeInOut(duration: 1.35).repeatForever(autoreverses: true)) {
                isExpanded = true
            }
        }
    }
}

public struct APTStatusPill: View {
    @Environment(\.aptTheme) private var theme

    public let text: String
    public let tone: APTStatusTone
    public let systemImage: String?
    public let isPulsing: Bool
    public let isMonospaced: Bool
    public let truncationMode: Text.TruncationMode

    public init(
        _ text: String,
        tone: APTStatusTone = .neutral,
        systemImage: String? = nil,
        isPulsing: Bool = false,
        isMonospaced: Bool = false,
        truncationMode: Text.TruncationMode = .tail
    ) {
        self.text = text
        self.tone = tone
        self.systemImage = systemImage
        self.isPulsing = isPulsing
        self.isMonospaced = isMonospaced
        self.truncationMode = truncationMode
    }

    public var body: some View {
        HStack(spacing: 4) {
            if isPulsing {
                LivePulseDot(color: tone.foreground(in: theme), isAnimating: true, size: 6)
            } else if let systemImage, !systemImage.isEmpty {
                Image(systemName: systemImage)
                    .font(.system(size: 10, weight: .semibold))
            }

            Text(text)
                .font(
                    isMonospaced
                        ? .system(size: 11, weight: .medium, design: .monospaced)
                        : .system(size: 11, weight: .medium)
                )
                .monospacedDigit()
                .lineLimit(1)
                .truncationMode(truncationMode)
        }
        .foregroundStyle(tone.foreground(in: theme))
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(
            Capsule(style: .continuous)
                .fill(tone.background(in: theme))
        )
        .overlay(
            Capsule(style: .continuous)
                .strokeBorder(tone.borderColor(in: theme), lineWidth: 1)
        )
    }
}

public struct LSOfflineBanner: View {
    @Environment(\.aptTheme) private var theme

    public let hostName: String
    public let detail: String?

    public init(hostName: String, detail: String? = nil) {
        self.hostName = hostName
        self.detail = detail
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "bolt.horizontal.circle.fill")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(theme.warn)
                .padding(.top, 1)

            VStack(alignment: .leading, spacing: 3) {
                Text("\(hostName) 桌面端 Antigravity 未运行")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)

                Text(detail ?? "已切换至快照与外部引擎模式：可继续浏览档案、管理任务/待办及派发 Codex / Claude 线程。")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 0)
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(theme.warnSoft)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(theme.warn.opacity(0.32), lineWidth: 1)
        )
    }
}

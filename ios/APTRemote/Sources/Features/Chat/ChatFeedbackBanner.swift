import SwiftUI

public enum ChatFeedbackKind: String, Sendable, Equatable {
    case info
    case success
    case warning
    case error
}

public enum ChatFeedbackOrigin: String, Sendable, Equatable {
    case load
    case send
    case cancel
    case attachment
    case general
}

public struct ChatFeedbackBanner: Identifiable, Sendable, Equatable {
    public let id: UUID
    public let kind: ChatFeedbackKind
    public let origin: ChatFeedbackOrigin
    public let message: String
    public let autoDismissSeconds: TimeInterval?
    public let isProgress: Bool

    public init(
        id: UUID = UUID(),
        kind: ChatFeedbackKind,
        origin: ChatFeedbackOrigin = .general,
        message: String,
        autoDismissSeconds: TimeInterval? = nil,
        isProgress: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.origin = origin
        self.message = message
        self.autoDismissSeconds = autoDismissSeconds
        self.isProgress = isProgress
    }
}

public struct ChatFeedbackHapticTrigger: Equatable, Sendable {
    public let token: Int
    public let kind: ChatFeedbackKind

    public init(token: Int, kind: ChatFeedbackKind) {
        self.token = token
        self.kind = kind
    }
}

@MainActor
public struct ChatFeedbackToastOverlay: View {
    @Environment(\.aptTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let banner: ChatFeedbackBanner?
    public let onDismiss: (UUID) -> Void

    public init(banner: ChatFeedbackBanner?, onDismiss: @escaping (UUID) -> Void) {
        self.banner = banner
        self.onDismiss = onDismiss
    }

    public var body: some View {
        ZStack(alignment: .top) {
            if let banner {
                toastCard(for: banner)
                    .transition(
                        reduceMotion
                            ? .opacity
                            : .opacity.combined(with: .scale(scale: 0.96, anchor: .top))
                    )
            }
        }
        .frame(maxWidth: .infinity, alignment: .top)
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .allowsHitTesting(banner != nil)
        .animation(
            reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.32, dampingFraction: 0.86),
            value: banner
        )
        .task(id: banner?.id) {
            guard let banner,
                  let delay = banner.autoDismissSeconds,
                  delay > 0 else {
                return
            }
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            onDismiss(banner.id)
        }
    }

    private func toastCard(for banner: ChatFeedbackBanner) -> some View {
        let tone = toneColor(for: banner.kind)
        return HStack(spacing: 10) {
            ZStack {
                if banner.isProgress {
                    ProgressView()
                        .controlSize(.small)
                        .tint(tone)
                } else {
                    Image(systemName: iconName(for: banner.kind))
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(tone)
                        .contentTransition(.symbolEffect(.replace))
                }
            }
            .frame(width: 18, height: 18)

            Text(banner.message)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(theme.textPrimary)
                .lineLimit(3)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 10)

            Button {
                onDismiss(banner.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(theme.textSecondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭提示")
        }
        .padding(.leading, 14)
        .padding(.trailing, 2)
        .frame(minHeight: 44)
        .background(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .fill(theme.card.opacity(theme.isDark ? 0.45 : 0.58))
        )
        .aptLiquidGlassRoundedRect(
            cornerRadius: 22,
            fallbackFill: theme.card,
            fallbackBorder: tone.opacity(0.42)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .strokeBorder(tone.opacity(theme.isDark ? 0.28 : 0.22), lineWidth: 0.75)
        )
        .frame(maxWidth: 480)
        .shadow(
            color: theme.isDark ? Color.black.opacity(0.28) : Color.black.opacity(0.08),
            radius: 12,
            x: 0,
            y: 4
        )
    }

    private func toneColor(for kind: ChatFeedbackKind) -> Color {
        switch kind {
        case .info: return theme.accent
        case .success: return theme.ok
        case .warning: return theme.warn
        case .error: return theme.danger
        }
    }

    private func iconName(for kind: ChatFeedbackKind) -> String {
        switch kind {
        case .info: return "info.circle.fill"
        case .success: return "checkmark.circle.fill"
        case .warning: return "exclamationmark.triangle.fill"
        case .error: return "xmark.octagon.fill"
        }
    }
}

public extension View {
    func aptChatFeedbackHaptics(token: Int, kind: ChatFeedbackKind) -> some View {
        self.sensoryFeedback(trigger: ChatFeedbackHapticTrigger(token: token, kind: kind)) { oldValue, newValue in
            guard newValue.token > oldValue.token else { return nil }
            switch newValue.kind {
            case .info:
                return .impact(weight: .light)
            case .success:
                return .success
            case .warning:
                return .warning
            case .error:
                return .error
            }
        }
    }
}

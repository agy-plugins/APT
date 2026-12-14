import SwiftUI

public enum ChatFeedbackKind: String, Sendable, Equatable {
    case info
    case success
    case warning
    case error
}

public struct ChatFeedbackBanner: Identifiable, Sendable, Equatable {
    public let id: UUID
    public let kind: ChatFeedbackKind
    public let message: String
    public let autoDismissSeconds: TimeInterval?
    public let isProgress: Bool

    public init(
        id: UUID = UUID(),
        kind: ChatFeedbackKind,
        message: String,
        autoDismissSeconds: TimeInterval? = nil,
        isProgress: Bool = false
    ) {
        self.id = id
        self.kind = kind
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

    public let banner: ChatFeedbackBanner?
    public let onDismiss: (UUID) -> Void

    public init(banner: ChatFeedbackBanner?, onDismiss: @escaping (UUID) -> Void) {
        self.banner = banner
        self.onDismiss = onDismiss
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let banner {
                toastCard(for: banner)
                    .id(banner.id)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .frame(maxWidth: .infinity, alignment: .top)
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .allowsHitTesting(banner != nil)
        .animation(.spring(response: 0.34, dampingFraction: 0.82), value: banner)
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
            if banner.isProgress {
                ProgressView()
                    .controlSize(.small)
                    .tint(tone)
                    .frame(width: 18, height: 18)
            } else {
                Image(systemName: iconName(for: banner.kind))
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(tone)
                    .frame(width: 18, height: 18)
            }

            Text(banner.message)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(theme.textPrimary)
                .lineLimit(3)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 4)

            Button {
                onDismiss(banner.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(theme.textSecondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭提示")
        }
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .padding(.vertical, 4)
        .frame(minHeight: 44)
        .aptLiquidGlassCapsule(
            fallbackFill: theme.card,
            fallbackBorder: tone.opacity(0.45),
            interactive: false
        )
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
                return .impact(weight: .medium)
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

import SwiftUI
import UIKit

@MainActor
public final class HostStreamImageCache {
    public static let shared = HostStreamImageCache()
    private let cache = NSCache<NSString, UIImage>()

    private init() {
        cache.countLimit = 48
        cache.totalCostLimit = 64 * 1024 * 1024
    }

    public func image(for key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    public func store(_ image: UIImage, for key: String) {
        let cost = Int(image.size.width * image.size.height * 4)
        cache.setObject(image, forKey: key as NSString, cost: max(1, cost))
    }
}

@MainActor
public struct AuthenticatedStreamImageView: View {
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let scopeKey: String
    public let uri: String
    public let displayName: String
    public let store: MultiHostStore
    public let onTap: () -> Void

    @State private var uiImage: UIImage?
    @State private var isLoading = false
    @State private var errorText: String?

    public init(
        host: HostProfile,
        scopeKey: String,
        uri: String,
        displayName: String,
        store: MultiHostStore,
        onTap: @escaping () -> Void
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.uri = uri
        self.displayName = displayName
        self.store = store
        self.onTap = onTap
    }

    private var cacheKey: String {
        "\(host.id.uuidString)::\(scopeKey)::\(uri)"
    }

    public var body: some View {
        Button(action: onTap) {
            ZStack {
                if let uiImage {
                    Image(uiImage: uiImage)
                        .resizable()
                        .scaledToFill()
                        .frame(maxWidth: 240, maxHeight: 180)
                        .clipped()
                } else if isLoading {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(theme.elevated)
                        .frame(width: 180, height: 112)
                        .overlay {
                            VStack(spacing: 6) {
                                ProgressView()
                                Text(displayName)
                                    .font(.system(size: 11))
                                    .foregroundStyle(theme.textMuted)
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 10)
                        }
                } else {
                    HStack(spacing: 6) {
                        Image(systemName: "photo")
                            .font(.system(size: 13, weight: .semibold))
                        Text(displayName)
                            .font(.system(size: 12.5, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(HostFileCategory.image.pillForeground(isDark: theme.isDark))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(HostFileCategory.image.pillBackground(isDark: theme.isDark))
                    )
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(theme.border, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .task(id: cacheKey) {
            await loadIfNeeded()
        }
    }

    private func loadIfNeeded() async {
        guard !uri.isEmpty else { return }
        if let cached = HostStreamImageCache.shared.image(for: cacheKey) {
            self.uiImage = cached
            return
        }
        isLoading = true
        errorText = nil
        defer { isLoading = false }
        do {
            let (data, _) = try await store.client.fetchStreamFileData(
                host: host,
                scopeKey: scopeKey,
                uri: uri,
                maxBytes: 24 * 1024 * 1024
            )
            if let decoded = UIImage(data: data) {
                HostStreamImageCache.shared.store(decoded, for: cacheKey)
                self.uiImage = decoded
            }
        } catch let err as APTRemoteError {
            errorText = err.friendlyV2FeatureMessage(featureName: "图片实时串流", apiRevision: host.apiRevision)
        } catch {
            errorText = error.localizedDescription
        }
    }
}

@MainActor
public struct ZoomableStreamImageView: View {
    @Environment(\.aptTheme) private var theme

    public let image: UIImage
    public let title: String

    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    @State private var savedToast: String?

    public init(image: UIImage, title: String) {
        self.image = image
        self.title = title
    }

    public var body: some View {
        ZStack(alignment: .bottom) {
            GeometryReader { geo in
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(width: geo.size.width, height: geo.size.height)
                    .scaleEffect(scale)
                    .offset(offset)
                    .gesture(
                        MagnifyGesture()
                            .onChanged { value in
                                let next = lastScale * value.magnification
                                scale = min(5.0, max(1.0, next))
                            }
                            .onEnded { _ in
                                lastScale = scale
                                if scale <= 1.01 {
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                                        scale = 1.0
                                        lastScale = 1.0
                                        offset = .zero
                                        lastOffset = .zero
                                    }
                                }
                            }
                    )
                    .simultaneousGesture(
                        DragGesture()
                            .onChanged { value in
                                guard scale > 1.05 else { return }
                                offset = CGSize(
                                    width: lastOffset.width + value.translation.width,
                                    height: lastOffset.height + value.translation.height
                                )
                            }
                            .onEnded { _ in
                                lastOffset = offset
                            }
                    )
                    .onTapGesture(count: 2) {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                            if scale > 1.1 {
                                scale = 1.0
                                lastScale = 1.0
                                offset = .zero
                                lastOffset = .zero
                            } else {
                                scale = 2.5
                                lastScale = 2.5
                            }
                        }
                    }
            }

            HStack(spacing: 12) {
                Text("\(Int(image.size.width))×\(Int(image.size.height))")
                    .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(theme.textSecondary)

                Spacer()

                if let savedToast {
                    Text(savedToast)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(theme.ok)
                }

                Button {
                    UIImageWriteToSavedPhotosAlbum(image, nil, nil, nil)
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    savedToast = "已保存至相册"
                } label: {
                    Label("保存相册", systemImage: "square.and.arrow.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                }
                .aptLiquidGlassCapsule(fallbackFill: theme.card, fallbackBorder: theme.border, interactive: true)
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }
}

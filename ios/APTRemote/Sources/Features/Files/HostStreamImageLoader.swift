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
    @State private var savedIsError = false
    @State private var saveCoordinator = PhotoAlbumSaveCoordinator()

    public init(image: UIImage, title: String) {
        self.image = image
        self.title = title
    }

    public var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .bottom) {
                Color(hex: 0x090B10)
                    .ignoresSafeArea()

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
                                offset = clampOffset(offset, scale: scale, viewport: geo.size)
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
                                } else {
                                    let clamped = clampOffset(offset, scale: scale, viewport: geo.size)
                                    withAnimation(.spring(response: 0.24, dampingFraction: 0.85)) {
                                        offset = clamped
                                        lastOffset = clamped
                                    }
                                }
                            }
                    )
                    .simultaneousGesture(
                        DragGesture()
                            .onChanged { value in
                                guard scale > 1.05 else { return }
                                let proposed = CGSize(
                                    width: lastOffset.width + value.translation.width,
                                    height: lastOffset.height + value.translation.height
                                )
                                offset = clampOffset(proposed, scale: scale, viewport: geo.size)
                            }
                            .onEnded { _ in
                                lastOffset = clampOffset(offset, scale: scale, viewport: geo.size)
                                offset = lastOffset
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
                                offset = clampOffset(offset, scale: 2.5, viewport: geo.size)
                                lastOffset = offset
                            }
                        }
                    }

                HStack(spacing: 10) {
                    Text("\(Int(image.size.width))×\(Int(image.size.height))")
                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Color.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(minHeight: 40)
                        .aptLiquidGlassCapsule(
                            fallbackFill: Color(hex: 0x161922),
                            fallbackBorder: Color.white.opacity(0.22)
                        )

                    Spacer()

                    if let savedToast {
                        Text(savedToast)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(savedIsError ? Color(hex: 0xF87171) : Color(hex: 0x4ADE80))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .aptLiquidGlassCapsule(
                                fallbackFill: Color(hex: 0x161922),
                                fallbackBorder: Color.white.opacity(0.22)
                            )
                            .task(id: savedToast) {
                                try? await Task.sleep(for: .seconds(2.2))
                                self.savedToast = nil
                            }
                    }

                    Button {
                        saveCoordinator.save(image) { errorText in
                            if let errorText {
                                UINotificationFeedbackGenerator().notificationOccurred(.error)
                                savedIsError = true
                                savedToast = "保存失败：\(errorText)"
                            } else {
                                UINotificationFeedbackGenerator().notificationOccurred(.success)
                                savedIsError = false
                                savedToast = "已保存至相册"
                            }
                        }
                    } label: {
                        Label("保存相册", systemImage: "square.and.arrow.down")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(Color.white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .frame(minHeight: 44)
                            .contentShape(Capsule())
                    }
                    .aptLiquidGlassCapsule(
                        fallbackFill: Color(hex: 0x161922),
                        fallbackBorder: Color.white.opacity(0.24),
                        interactive: true
                    )
                }
                .environment(\.colorScheme, .dark)
                .padding(.horizontal, 16)
                .padding(.top, 28)
                .padding(.bottom, 16)
                .background(
                    LinearGradient(
                        colors: [Color.black.opacity(0.0), Color.black.opacity(0.62)],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .ignoresSafeArea(edges: .bottom)
                    .allowsHitTesting(false)
                )
            }
        }
        .preferredColorScheme(.dark)
    }

    private func clampOffset(_ proposed: CGSize, scale: CGFloat, viewport: CGSize) -> CGSize {
        guard scale > 1.01 else { return .zero }
        let maxX = max(0, (viewport.width * (scale - 1.0)) * 0.5 + 24)
        let maxY = max(0, (viewport.height * (scale - 1.0)) * 0.5 + 24)
        return CGSize(
            width: min(maxX, max(-maxX, proposed.width)),
            height: min(maxY, max(-maxY, proposed.height))
        )
    }
}

@MainActor
private final class PhotoAlbumSaveCoordinator: NSObject {
    private var completion: ((String?) -> Void)?

    func save(_ image: UIImage, completion: @escaping (String?) -> Void) {
        self.completion = completion
        UIImageWriteToSavedPhotosAlbum(
            image,
            self,
            #selector(handleImage(_:didFinishSavingWithError:contextInfo:)),
            nil
        )
    }

    @objc nonisolated private func handleImage(
        _ image: UIImage,
        didFinishSavingWithError error: NSError?,
        contextInfo: UnsafeMutableRawPointer?
    ) {
        let errorText = error?.localizedDescription
        Task { @MainActor [weak self] in
            guard let self else { return }
            let cb = self.completion
            self.completion = nil
            cb?(errorText)
        }
    }
}

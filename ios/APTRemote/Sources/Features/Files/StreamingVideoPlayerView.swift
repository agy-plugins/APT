import AVFoundation
import AVKit
import SwiftUI

@MainActor
public struct StreamingVideoPlayerView: View {
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let scopeKey: String
    public let uri: String
    public let displayName: String
    public let tokenVault: TokenVaultProtocol

    @State private var player: AVPlayer?
    @State private var resourceLoader: AuthenticatedAVAssetResourceLoader?
    @State private var loadError: String?
    @State private var isPreparing = true
    @State private var isBuffering = true

    public init(
        host: HostProfile,
        scopeKey: String,
        uri: String,
        displayName: String,
        tokenVault: TokenVaultProtocol
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.uri = uri
        self.displayName = displayName
        self.tokenVault = tokenVault
    }

    public var body: some View {
        VStack(spacing: 12) {
            if let loadError {
                APTSectionCard(borderColor: theme.danger.opacity(0.4), background: theme.dangerSoft) {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("视频实时串流失败", systemImage: "exclamationmark.triangle.fill")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(theme.danger)
                        Text(loadError)
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.textPrimary)
                    }
                }
                .padding(16)
                Spacer()
            } else if let player {
                ZStack {
                    AVPlayerControllerRepresentable(player: player)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .ignoresSafeArea(edges: .bottom)

                    if isBuffering {
                        VStack(spacing: 10) {
                            ProgressView()
                                .tint(Color.white)
                            Text("正在缓冲 HTTP 206 视频流…")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(Color.white)
                            Text(displayName)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(Color.white.opacity(0.78))
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 14)
                        .aptLiquidGlassRoundedRect(
                            cornerRadius: 18,
                            fallbackFill: Color(hex: 0x14171F),
                            fallbackBorder: Color.white.opacity(0.18)
                        )
                        .environment(\.colorScheme, .dark)
                        .allowsHitTesting(false)
                        .transition(.opacity)
                    }
                }
            } else {
                Spacer()
                VStack(spacing: 10) {
                    ProgressView()
                    Text("正在建立 HTTP 206 加密视频串流…")
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary)
                    Text(displayName)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(theme.textMuted)
                }
                Spacer()
            }
        }
        .task(id: "\(host.id.uuidString)::\(scopeKey)::\(uri)") {
            await prepareAndMonitorPlayer()
        }
        .onDisappear {
            tearDownPlayer()
        }
    }

    private func tearDownPlayer() {
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        resourceLoader?.invalidate()
        resourceLoader = nil
    }

    private func prepareAndMonitorPlayer() async {
        tearDownPlayer()
        isPreparing = true
        isBuffering = true
        loadError = nil
        let startedAt = ContinuousClock.now
        do {
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            try? AVAudioSession.sharedInstance().setActive(true)

            let errorHolder = VideoStreamErrorHolder()
            let (asset, loader) = try HostFileStreamURLBuilder.makeAuthenticatedAVURLAsset(
                host: host,
                scopeKey: scopeKey,
                uri: uri,
                tokenVault: tokenVault,
                onError: { err in
                    Task { @MainActor in
                        errorHolder.error = err
                    }
                }
            )
            self.resourceLoader = loader
            let item = AVPlayerItem(asset: asset)
            let avPlayer = AVPlayer(playerItem: item)
            self.player = avPlayer
            avPlayer.play()
            isPreparing = false

            while !Task.isCancelled {
                if let remoteError = errorHolder.error {
                    let elapsed = startedAt.duration(to: .now)
                    let durationMs = max(0, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
                    ClientDiagnosticsStore.shared.record(
                        level: .error,
                        category: .stream,
                        event: "media_stream_failed",
                        routeTemplate: "/_r/api/v1/files/stream",
                        method: "GET",
                        durationMs: durationMs,
                        errorCode: remoteError.diagnosticCode,
                        hostOrigin: host.origin
                    )
                    self.loadError = remoteError.friendlyV2FeatureMessage(
                        featureName: "视频实时串流",
                        apiRevision: host.apiRevision
                    )
                    self.isBuffering = false
                    tearDownPlayer()
                    break
                }
                if item.status == .failed {
                    let rawMsg = item.error?.localizedDescription ?? "无法播放该媒体流"
                    let nsErr = item.error as NSError?
                    let elapsed = startedAt.duration(to: .now)
                    let durationMs = max(0, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
                    ClientDiagnosticsStore.shared.record(
                        level: .error,
                        category: .stream,
                        event: "media_stream_failed",
                        routeTemplate: "/_r/api/v1/files/stream",
                        method: "GET",
                        durationMs: durationMs,
                        errorCode: nsErr.map { "av_err_\($0.code)" } ?? "media_item_failed",
                        hostOrigin: host.origin
                    )
                    if nsErr?.code == -1100 || rawMsg.contains("404") {
                        let rev = host.apiRevision
                        self.loadError = "当前宿主机 APT 桌面插件版本较低（rev \(rev)）或文件不存在，暂不支持视频实时串流；升级桌面端 APT 插件后即可解锁。"
                    } else {
                        self.loadError = rawMsg
                    }
                    self.isBuffering = false
                    tearDownPlayer()
                    break
                }
                if item.status == .readyToPlay {
                    let elapsed = startedAt.duration(to: .now)
                    let durationMs = max(0, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
                    ClientDiagnosticsStore.shared.record(
                        level: .info,
                        category: .stream,
                        event: "media_stream_ready",
                        routeTemplate: "/_r/api/v1/files/stream",
                        method: "GET",
                        httpStatus: 206,
                        durationMs: durationMs,
                        hostOrigin: host.origin
                    )
                    withAnimation(.easeOut(duration: 0.2)) {
                        self.isBuffering = false
                    }
                    break
                }
                try? await Task.sleep(for: .milliseconds(200))
            }
        } catch let err as APTRemoteError {
            isPreparing = false
            isBuffering = false
            let elapsed = startedAt.duration(to: .now)
            let durationMs = max(0, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
            ClientDiagnosticsStore.shared.record(
                level: .error,
                category: .stream,
                event: "media_stream_failed",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                durationMs: durationMs,
                errorCode: err.diagnosticCode,
                hostOrigin: host.origin
            )
            loadError = err.friendlyV2FeatureMessage(featureName: "视频实时串流", apiRevision: host.apiRevision)
        } catch {
            isPreparing = false
            isBuffering = false
            let elapsed = startedAt.duration(to: .now)
            let durationMs = max(0, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
            ClientDiagnosticsStore.shared.record(
                level: .error,
                category: .stream,
                event: "media_stream_failed",
                routeTemplate: "/_r/api/v1/files/stream",
                method: "GET",
                durationMs: durationMs,
                errorCode: "media_prepare_error",
                hostOrigin: host.origin
            )
            loadError = error.localizedDescription
        }
    }
}

@MainActor
private final class VideoStreamErrorHolder {
    var error: APTRemoteError?
}

private struct AVPlayerControllerRepresentable: UIViewControllerRepresentable {
    let player: AVPlayer

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.showsPlaybackControls = true
        controller.allowsPictureInPicturePlayback = true
        controller.canStartPictureInPictureAutomaticallyFromInline = true
        return controller
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {
        if uiViewController.player !== player {
            uiViewController.player = player
        }
    }

    static func dismantleUIViewController(_ uiViewController: AVPlayerViewController, coordinator: ()) {
        uiViewController.player?.pause()
        uiViewController.player = nil
    }
}

import SwiftUI

@main
@MainActor
public struct APTRemoteApp: App {
    @Environment(\.scenePhase) private var scenePhase

    @State private var store = MultiHostStore()
    @State private var router = AppRouter()
    @State private var themeStore = APTThemeStore()
    @State private var foregroundRefreshTask: Task<Void, Never>?

    public init() {}

    public var body: some Scene {
        WindowGroup {
            APTRootAdaptiveWrapper(store: store, router: router, themeStore: themeStore)
                .preferredColorScheme(themeStore.preset.preferredColorScheme)
                .task {
                    router.isSceneActive = (scenePhase == .active)
                    store.hydrateFromSWR()
                    ClientDiagnosticsStore.shared.record(
                        level: .info,
                        category: .lifecycle,
                        event: "app_cold_start",
                        meta: ["hostCount": .int(store.hosts.count)]
                    )
                    await store.refreshAllHosts(reason: .coldStart)
                    if router.isSceneActive {
                        let routerRef = router
                        store.startAdaptivePolling(
                            destinationProvider: { routerRef.selectedDestination },
                            isActiveProvider: { routerRef.isSceneActive }
                        )
                    }
                }
                .onChange(of: scenePhase) { _, newPhase in
                    router.isSceneActive = (newPhase == .active)
                    let phaseLabel: String
                    switch newPhase {
                    case .active: phaseLabel = "active"
                    case .inactive: phaseLabel = "inactive"
                    case .background: phaseLabel = "background"
                    @unknown default: phaseLabel = "unknown"
                    }
                    ClientDiagnosticsStore.shared.record(
                        level: .info,
                        category: .lifecycle,
                        event: "scene_phase_changed",
                        meta: ["phase": .string(phaseLabel)]
                    )
                    switch newPhase {
                    case .active:
                        foregroundRefreshTask?.cancel()
                        let routerRef = router
                        let storeRef = store
                        foregroundRefreshTask = Task {
                            await storeRef.refreshAllHosts(reason: .foreground)
                            guard !Task.isCancelled, routerRef.isSceneActive else { return }
                            storeRef.startAdaptivePolling(
                                destinationProvider: { routerRef.selectedDestination },
                                isActiveProvider: { routerRef.isSceneActive }
                            )
                        }
                    case .inactive, .background:
                        foregroundRefreshTask?.cancel()
                        foregroundRefreshTask = nil
                        store.stopPolling()
                    @unknown default:
                        foregroundRefreshTask?.cancel()
                        foregroundRefreshTask = nil
                        store.stopPolling()
                    }
                }
        }
    }
}

@MainActor
private struct APTRootAdaptiveWrapper: View {
    @Environment(\.colorScheme) private var systemColorScheme

    let store: MultiHostStore
    let router: AppRouter
    let themeStore: APTThemeStore

    var body: some View {
        RootTabView(store: store, router: router, themeStore: themeStore)
            .environment(\.aptTheme, themeStore.palette(for: systemColorScheme))
    }
}

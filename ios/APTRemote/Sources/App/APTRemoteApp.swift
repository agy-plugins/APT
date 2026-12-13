import SwiftUI

@main
@MainActor
public struct APTRemoteApp: App {
    @Environment(\.scenePhase) private var scenePhase

    @State private var store = MultiHostStore()
    @State private var router = AppRouter()
    @State private var themeStore = APTThemeStore()

    public init() {}

    public var body: some Scene {
        WindowGroup {
            RootTabView(store: store, router: router, themeStore: themeStore)
                .environment(\.aptTheme, themeStore.palette)
                .preferredColorScheme(themeStore.palette.colorScheme)
                .task {
                    router.isSceneActive = (scenePhase == .active)
                    store.hydrateFromSWR()
                    await store.refreshAllHosts(reason: .coldStart)
                    if router.isSceneActive {
                        store.startAdaptivePolling(
                            destinationProvider: { router.selectedDestination },
                            isActiveProvider: { router.isSceneActive }
                        )
                    }
                }
                .onChange(of: scenePhase) { _, newPhase in
                    router.isSceneActive = (newPhase == .active)
                    switch newPhase {
                    case .active:
                        Task {
                            await store.refreshAllHosts(reason: .foreground)
                            store.startAdaptivePolling(
                                destinationProvider: { router.selectedDestination },
                                isActiveProvider: { router.isSceneActive }
                            )
                        }
                    case .inactive, .background:
                        store.stopPolling()
                    @unknown default:
                        store.stopPolling()
                    }
                }
        }
    }
}

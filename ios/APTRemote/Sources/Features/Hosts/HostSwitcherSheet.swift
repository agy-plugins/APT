import SwiftUI

public struct HostSwitcherSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme
    @Environment(\.colorScheme) private var systemColorScheme

    public let store: MultiHostStore
    public let router: AppRouter
    public let themeStore: APTThemeStore

    #if DEBUG && APT_ALLOW_LOOPBACK_HTTP
    @AppStorage(OriginSecurityPolicy.allowLoopbackUserDefaultsKey)
    private var allowLoopbackHTTP: Bool = false
    #endif

    public init(store: MultiHostStore, router: AppRouter, themeStore: APTThemeStore) {
        self.store = store
        self.router = router
        self.themeStore = themeStore
    }

    public var body: some View {
        NavigationStack {
            List {
                Section("已绑定宿主机") {
                    if store.hosts.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("尚未绑定任何 APT 宿主机")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(theme.textPrimary)
                            Text("在桌面端 APT 设置中开启「远程访问」，生成配对二维码或 8 位短码即可多机接入。")
                                .font(.system(size: 12.5))
                                .foregroundStyle(theme.textSecondary)
                        }
                        .padding(.vertical, 6)
                    } else {
                        ForEach(store.hosts) { host in
                            let snap = store.snapshotsByHostId[host.id]
                            let isActive = store.activeHost?.id == host.id
                            HStack(spacing: 8) {
                                Button {
                                    store.selectHost(host.id)
                                    router.resetNavigationForHostSwitch()
                                    dismiss()
                                } label: {
                                    HostStatusRow(host: host, snapshot: snap, isActive: isActive)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                Button {
                                    router.hostDetailTarget = host
                                } label: {
                                    Image(systemName: "info.circle")
                                        .font(.system(size: 17))
                                        .foregroundStyle(theme.textSecondary)
                                        .frame(minWidth: 44, minHeight: 44)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("宿主机详情")
                            }

                            if isActive, let projects = snap?.projects, !projects.isEmpty {
                                ForEach(projects) { proj in
                                    let isProjSelected = store.activeScopeKey == proj.scopeKey
                                    Button {
                                        store.selectScope(
                                            hostId: host.id,
                                            scopeKey: proj.scopeKey,
                                            coordinatorId: proj.coordinatorId
                                        )
                                        router.resetNavigationForHostSwitch()
                                        dismiss()
                                    } label: {
                                        HStack(spacing: 8) {
                                            Image(systemName: isProjSelected ? "checkmark.circle.fill" : "folder")
                                                .font(.system(size: 13))
                                                .foregroundStyle(isProjSelected ? theme.accent : theme.textMuted)
                                            Text(proj.projectName)
                                                .font(.system(size: 13.5, weight: isProjSelected ? .semibold : .regular))
                                                .foregroundStyle(theme.textPrimary)
                                                .lineLimit(1)
                                                .truncationMode(.tail)
                                            Spacer(minLength: 4)
                                            if !proj.defaultBranch.isEmpty {
                                                Text(proj.defaultBranch)
                                                    .font(.system(size: 11, design: .monospaced))
                                                    .foregroundStyle(theme.textMuted)
                                                    .lineLimit(1)
                                                    .truncationMode(.middle)
                                                    .frame(maxWidth: 120, alignment: .trailing)
                                            }
                                            if proj.coordinatorLive?.isRunning == true {
                                                LivePulseDot(color: theme.ok, isAnimating: true, size: 6)
                                            }
                                        }
                                        .padding(.leading, 18)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
                .listRowBackground(theme.card)

                if store.hosts.count > 1 {
                    Section {
                        Toggle(
                            "全部终端汇总模式",
                            isOn: Binding(
                                get: { store.showAllHostsSummary },
                                set: { store.showAllHostsSummary = $0 }
                            )
                        )
                        .font(.system(size: 13.5))
                    } header: {
                        Text("多终端视图隔离")
                    } footer: {
                        Text("默认关闭：切换某终端后严格 100% 隔离收件箱、任务、总控、看板与角标；开启后可跨终端合并查看待决策与任务。")
                    }
                    .listRowBackground(theme.card)
                }

                Section("界面主题预设（原生与看板实时同步）") {
                    ForEach(APTThemePreset.allCases) { preset in
                        Button {
                            themeStore.preset = preset
                        } label: {
                            HStack {
                                Circle()
                                    .fill(preset.palette(for: systemColorScheme).accent)
                                    .frame(width: 12, height: 12)
                                Text(preset.displayName)
                                    .foregroundStyle(theme.textPrimary)
                                Spacer()
                                if themeStore.preset == preset {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(theme.accent)
                                }
                            }
                            .frame(minHeight: 36)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .listRowBackground(theme.card)

                #if DEBUG && APT_ALLOW_LOOPBACK_HTTP
                Section("开发者调试选项（仅 Debug 构建可见）") {
                    Toggle("允许回环明文 HTTP (localhost / 127.0.0.1)", isOn: $allowLoopbackHTTP)
                        .font(.system(size: 13.5))
                }
                .listRowBackground(theme.card)
                #endif
            }
            .aptThemedListSurface(theme)
            .navigationTitle("宿主机与项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        router.pendingPairAfterSwitcherDismiss = .newHost
                        dismiss()
                    } label: {
                        Label("配对主机", systemImage: "qrcode.viewfinder")
                    }
                }
            }
            .sheet(item: Binding(
                get: { router.hostDetailTarget },
                set: { router.hostDetailTarget = $0 }
            )) { targetHost in
                HostDetailSheet(host: targetHost, store: store, router: router)
            }
        }
    }
}

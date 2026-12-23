import SwiftUI

public struct APTHostProjectFilterOption: Identifiable, Equatable, Sendable {
    public var id: String { scopeKey }
    public let scopeKey: String
    public let projectName: String

    public init(scopeKey: String, projectName: String) {
        self.scopeKey = scopeKey
        self.projectName = projectName
    }
}

/// 顶栏固定哑光宿主/项目双筛选条：使用实底卡片表面避免与 iOS 26 导航栏触发 Glass-on-Glass 叠糊
public struct APTHostProjectFilterBar: View {
    @Environment(\.aptTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let hostLabel: String
    public let hostStatus: HostConnectionStatus?
    public let isHostPulsing: Bool
    public let projects: [APTHostProjectFilterOption]
    @Binding public var selectedProjectScopeFilter: String?
    public let onTapHostSwitcher: () -> Void

    public init(
        hostLabel: String,
        hostStatus: HostConnectionStatus?,
        isHostPulsing: Bool,
        projects: [APTHostProjectFilterOption],
        selectedProjectScopeFilter: Binding<String?>,
        onTapHostSwitcher: @escaping () -> Void
    ) {
        self.hostLabel = hostLabel
        self.hostStatus = hostStatus
        self.isHostPulsing = isHostPulsing
        self.projects = projects
        self._selectedProjectScopeFilter = selectedProjectScopeFilter
        self.onTapHostSwitcher = onTapHostSwitcher
    }

    @MainActor
    public init(
        store: MultiHostStore,
        selectedProjectScopeFilter: Binding<String?>,
        onTapHostSwitcher: @escaping () -> Void
    ) {
        let resolvedHostLabel: String
        if store.showAllHostsSummary {
            resolvedHostLabel = "全部终端"
        } else {
            resolvedHostLabel = store.activeHostSnapshot?.hostName ?? store.activeHost?.name ?? "选择终端"
        }
        let status = store.activeHostSnapshot?.status
        let options = store.displayedProjects.map {
            APTHostProjectFilterOption(
                scopeKey: $0.project.scopeKey,
                projectName: $0.project.projectName
            )
        }
        self.init(
            hostLabel: resolvedHostLabel,
            hostStatus: status,
            isHostPulsing: status == .online,
            projects: options,
            selectedProjectScopeFilter: selectedProjectScopeFilter,
            onTapHostSwitcher: onTapHostSwitcher
        )
    }

    nonisolated public static func usesStrongBorder(for theme: APTThemePalette) -> Bool {
        !theme.isDark
    }

    nonisolated public static func borderColor(for theme: APTThemePalette) -> Color {
        usesStrongBorder(for: theme) ? theme.strongBorder : theme.border
    }

    nonisolated public static func shadowColor(for theme: APTThemePalette) -> Color {
        theme.isDark ? Color.clear : Color.black.opacity(0.035)
    }

    private var hostDotColor: Color {
        guard let hostStatus else { return theme.textMuted }
        switch hostStatus {
        case .online: return theme.ok
        case .lsOffline, .rateLimited: return theme.warn
        case .syncing: return theme.accent
        case .unreachable, .unauthorized: return theme.danger
        }
    }

    private var selectedProjectLabel: String {
        if let scope = selectedProjectScopeFilter,
           let matched = projects.first(where: { $0.scopeKey == scope }) {
            return matched.projectName
        }
        return "全部项目 (\(projects.count))"
    }

    public var body: some View {
        HStack(spacing: 8) {
            Button(action: onTapHostSwitcher) {
                HStack(spacing: 6) {
                    LivePulseDot(
                        color: hostDotColor,
                        isAnimating: isHostPulsing,
                        size: 6.5
                    )
                    .fixedSize(horizontal: true, vertical: false)

                    Text(hostLabel)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Image(systemName: "chevron.down")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(theme.textMuted)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .buttonStyle(APTFilterPillButtonStyle(theme: theme, reduceMotion: reduceMotion))
            .accessibilityLabel("切换宿主机，当前为 \(hostLabel)")

            Menu {
                Button {
                    selectedProjectScopeFilter = nil
                } label: {
                    Label(
                        "全部项目 (\(projects.count))",
                        systemImage: selectedProjectScopeFilter == nil ? "checkmark" : "square.grid.2x2"
                    )
                }

                if !projects.isEmpty {
                    Divider()
                    ForEach(projects) { item in
                        Button {
                            selectedProjectScopeFilter = item.scopeKey
                        } label: {
                            Label(
                                item.projectName,
                                systemImage: selectedProjectScopeFilter == item.scopeKey ? "checkmark" : "folder"
                            )
                        }
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Text(selectedProjectLabel)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(theme.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Image(systemName: "chevron.down")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(theme.textMuted)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .aptMatteFilterPillContainer(theme: theme)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .accessibilityLabel("筛选项目，当前为 \(selectedProjectLabel)")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct APTFilterPillButtonStyle: ButtonStyle {
    let theme: APTThemePalette
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .aptMatteFilterPillContainer(theme: theme, isPressed: configuration.isPressed)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.98 : 1.0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isPressed)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
    }
}

private extension View {
    func aptMatteFilterPillContainer(theme: APTThemePalette, isPressed: Bool = false) -> some View {
        self
            .padding(.horizontal, 12)
            .frame(height: 34)
            .background(
                Capsule(style: .continuous)
                    .fill(isPressed ? theme.elevated : theme.card)
            )
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(APTHostProjectFilterBar.borderColor(for: theme), lineWidth: 0.75)
            )
            .shadow(
                color: APTHostProjectFilterBar.shadowColor(for: theme),
                radius: 8,
                x: 0,
                y: 2
            )
    }
}

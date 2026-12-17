import Foundation
import Observation
import SwiftUI

public enum APTThemePreset: String, CaseIterable, Identifiable, Codable, Sendable {
    case systemAdaptive = "system_adaptive"
    case t3Dark = "t3_dark"
    case t3Light = "t3_light"
    case t3Grove = "t3_grove"
    case aptSky = "apt_sky"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .systemAdaptive: return "跟随系统（iOS 26 液态玻璃）"
        case .t3Dark: return "T3 暗黑"
        case .t3Light: return "T3 极简浅色"
        case .t3Grove: return "T3 Grove"
        case .aptSky: return "APT 原生蓝"
        }
    }

    public var preferredColorScheme: ColorScheme? {
        switch self {
        case .systemAdaptive: return nil
        case .t3Light: return .light
        case .t3Dark, .t3Grove, .aptSky: return .dark
        }
    }

    public var palette: APTThemePalette {
        APTThemePalette.forPreset(self, systemColorScheme: .light)
    }

    public func palette(for systemColorScheme: ColorScheme) -> APTThemePalette {
        APTThemePalette.forPreset(self, systemColorScheme: systemColorScheme)
    }
}

public struct APTThemePalette: Sendable, Equatable {
    public let preset: APTThemePreset
    public let isDark: Bool

    public let canvasHex: String
    public let shellHex: String
    public let cardHex: String
    public let elevatedHex: String
    public let textPrimaryHex: String
    public let textSecondaryHex: String
    public let textMutedHex: String
    public let borderCss: String
    public let accentHex: String
    public let accentSolidHex: String
    public let accentForegroundHex: String
    public let okHex: String
    public let warnHex: String
    public let dangerHex: String

    public let canvas: Color
    public let shell: Color
    public let card: Color
    public let elevated: Color
    public let border: Color
    public let strongBorder: Color
    public let textPrimary: Color
    public let textSecondary: Color
    public let textMuted: Color
    public let accent: Color
    public let accentSolid: Color
    public let accentForeground: Color
    public let accentSoft: Color
    public let accentSoftAlpha: Double
    public let ok: Color
    public let okSoft: Color
    public let okSoftAlpha: Double
    public let warn: Color
    public let warnSoft: Color
    public let warnSoftAlpha: Double
    public let danger: Color
    public let dangerSoft: Color
    public let dangerSoftAlpha: Double

    public var colorScheme: ColorScheme {
        isDark ? .dark : .light
    }

    /// 供 WKWebView 注入与 `themeChange` 事件同步使用的标准 CSS 变量载荷（与 preload-shim.js 一致）
    public var webBridgePayload: [String: Any] {
        [
            "scheme": isDark ? "dark" : "light",
            "mode": isDark ? "dark" : "light",
            "isDark": isDark,
            "background": canvasHex,
            "foreground": textPrimaryHex,
            "card": cardHex,
            "cardForeground": textPrimaryHex,
            "muted": elevatedHex,
            "mutedForeground": textSecondaryHex,
            "border": borderCss,
            "accent": accentHex,
            "accentForeground": accentForegroundHex,
        ]
    }

    public static func forPreset(
        _ preset: APTThemePreset,
        systemColorScheme: ColorScheme = .light
    ) -> APTThemePalette {
        switch preset {
        case .systemAdaptive:
            return systemColorScheme == .dark ? adaptiveDark : adaptiveLight
        case .t3Dark:
            return APTThemePalette(
                preset: .t3Dark,
                isDark: true,
                canvasHex: "#16161A",
                shellHex: "#111114",
                cardHex: "#1E1E23",
                elevatedHex: "#26262D",
                textPrimaryHex: "#ECEEF4",
                textSecondaryHex: "#A1A1AA",
                textMutedHex: "#8E8E98",
                borderCss: "rgba(255,255,255,0.085)",
                accentHex: "#93A2FA",
                accentSolidHex: "#4F46E5",
                accentForegroundHex: "#FFFFFF",
                okHex: "#34D399",
                warnHex: "#F59E0B",
                dangerHex: "#FB8686",
                canvas: Color(hex: 0x16161A),
                shell: Color(hex: 0x111114),
                card: Color(hex: 0x1E1E23),
                elevated: Color(hex: 0x26262D),
                border: Color.white.opacity(0.085),
                strongBorder: Color.white.opacity(0.16),
                textPrimary: Color(hex: 0xECEEF4),
                textSecondary: Color(hex: 0xA1A1AA),
                textMuted: Color(hex: 0x8E8E98),
                accent: Color(hex: 0x93A2FA),
                accentSolid: Color(hex: 0x4F46E5),
                accentForeground: Color(hex: 0xFFFFFF),
                accentSoft: Color(hex: 0x93A2FA).opacity(0.14),
                accentSoftAlpha: 0.14,
                ok: Color(hex: 0x34D399),
                okSoft: Color(hex: 0x34D399).opacity(0.15),
                okSoftAlpha: 0.15,
                warn: Color(hex: 0xF59E0B),
                warnSoft: Color(hex: 0xF59E0B).opacity(0.15),
                warnSoftAlpha: 0.15,
                danger: Color(hex: 0xFB8686),
                dangerSoft: Color(hex: 0xFB8686).opacity(0.14),
                dangerSoftAlpha: 0.14
            )
        case .t3Light:
            return APTThemePalette(
                preset: .t3Light,
                isDark: false,
                canvasHex: "#FFFFFF",
                shellHex: "#F4F4F6",
                cardHex: "#F7F7F9",
                elevatedHex: "#EDEDF1",
                textPrimaryHex: "#18181B",
                textSecondaryHex: "#52525B",
                textMutedHex: "#5E5E68",
                borderCss: "rgba(24,24,27,0.09)",
                accentHex: "#4338CA",
                accentSolidHex: "#4338CA",
                accentForegroundHex: "#FFFFFF",
                okHex: "#065F46",
                warnHex: "#9E4706",
                dangerHex: "#B91C1C",
                canvas: Color(hex: 0xFFFFFF),
                shell: Color(hex: 0xF4F4F6),
                card: Color(hex: 0xF7F7F9),
                elevated: Color(hex: 0xEDEDF1),
                border: Color(hex: 0x18181B).opacity(0.09),
                strongBorder: Color(hex: 0x18181B).opacity(0.18),
                textPrimary: Color(hex: 0x18181B),
                textSecondary: Color(hex: 0x52525B),
                textMuted: Color(hex: 0x5E5E68),
                accent: Color(hex: 0x4338CA),
                accentSolid: Color(hex: 0x4338CA),
                accentForeground: Color(hex: 0xFFFFFF),
                accentSoft: Color(hex: 0x4338CA).opacity(0.11),
                accentSoftAlpha: 0.11,
                ok: Color(hex: 0x065F46),
                okSoft: Color(hex: 0x065F46).opacity(0.10),
                okSoftAlpha: 0.10,
                warn: Color(hex: 0x9E4706),
                warnSoft: Color(hex: 0x9E4706).opacity(0.12),
                warnSoftAlpha: 0.12,
                danger: Color(hex: 0xB91C1C),
                dangerSoft: Color(hex: 0xB91C1C).opacity(0.11),
                dangerSoftAlpha: 0.11
            )
        case .t3Grove:
            return APTThemePalette(
                preset: .t3Grove,
                isDark: true,
                canvasHex: "#131C18",
                shellHex: "#0F1613",
                cardHex: "#1A2520",
                elevatedHex: "#223029",
                textPrimaryHex: "#ECFDF5",
                textSecondaryHex: "#96DFBF",
                textMutedHex: "#5BB893",
                borderCss: "rgba(214,245,230,0.09)",
                accentHex: "#34D399",
                accentSolidHex: "#10B981",
                accentForegroundHex: "#081C15",
                okHex: "#34D399",
                warnHex: "#FBBF24",
                dangerHex: "#FC8B8B",
                canvas: Color(hex: 0x131C18),
                shell: Color(hex: 0x0F1613),
                card: Color(hex: 0x1A2520),
                elevated: Color(hex: 0x223029),
                border: Color(hex: 0xD6F5E6).opacity(0.09),
                strongBorder: Color(hex: 0xD6F5E6).opacity(0.18),
                textPrimary: Color(hex: 0xECFDF5),
                textSecondary: Color(hex: 0x96DFBF),
                textMuted: Color(hex: 0x5BB893),
                accent: Color(hex: 0x34D399),
                accentSolid: Color(hex: 0x10B981),
                accentForeground: Color(hex: 0x081C15),
                accentSoft: Color(hex: 0x34D399).opacity(0.15),
                accentSoftAlpha: 0.15,
                ok: Color(hex: 0x34D399),
                okSoft: Color(hex: 0x34D399).opacity(0.16),
                okSoftAlpha: 0.16,
                warn: Color(hex: 0xFBBF24),
                warnSoft: Color(hex: 0xFBBF24).opacity(0.15),
                warnSoftAlpha: 0.15,
                danger: Color(hex: 0xFC8B8B),
                dangerSoft: Color(hex: 0xFC8B8B).opacity(0.14),
                dangerSoftAlpha: 0.14
            )
        case .aptSky:
            return APTThemePalette(
                preset: .aptSky,
                isDark: true,
                canvasHex: "#131416",
                shellHex: "#111214",
                cardHex: "#1C1E22",
                elevatedHex: "#25282E",
                textPrimaryHex: "#F3F4F6",
                textSecondaryHex: "#C4C8D0",
                textMutedHex: "#9AA1AE",
                borderCss: "rgba(243,244,246,0.11)",
                accentHex: "#8AB4F8",
                accentSolidHex: "#2563EB",
                accentForegroundHex: "#FFFFFF",
                okHex: "#85BA71",
                warnHex: "#F59E0B",
                dangerHex: "#F28B82",
                canvas: Color(hex: 0x131416),
                shell: Color(hex: 0x111214),
                card: Color(hex: 0x1C1E22),
                elevated: Color(hex: 0x25282E),
                border: Color(hex: 0xF3F4F6).opacity(0.11),
                strongBorder: Color(hex: 0xF3F4F6).opacity(0.20),
                textPrimary: Color(hex: 0xF3F4F6),
                textSecondary: Color(hex: 0xC4C8D0),
                textMuted: Color(hex: 0x9AA1AE),
                accent: Color(hex: 0x8AB4F8),
                accentSolid: Color(hex: 0x2563EB),
                accentForeground: Color(hex: 0xFFFFFF),
                accentSoft: Color(hex: 0x8AB4F8).opacity(0.15),
                accentSoftAlpha: 0.15,
                ok: Color(hex: 0x85BA71),
                okSoft: Color(hex: 0x85BA71).opacity(0.15),
                okSoftAlpha: 0.15,
                warn: Color(hex: 0xF59E0B),
                warnSoft: Color(hex: 0xF59E0B).opacity(0.15),
                warnSoftAlpha: 0.15,
                danger: Color(hex: 0xF28B82),
                dangerSoft: Color(hex: 0xF28B82).opacity(0.15),
                dangerSoftAlpha: 0.15
            )
        }
    }

    public static var allVerifiedPalettes: [(name: String, palette: APTThemePalette)] {
        [
            ("adaptiveLight", adaptiveLight),
            ("adaptiveDark", adaptiveDark),
            ("t3Light", forPreset(.t3Light)),
            ("t3Dark", forPreset(.t3Dark)),
            ("t3Grove", forPreset(.t3Grove)),
            ("aptSky", forPreset(.aptSky)),
        ]
    }

    private static let adaptiveLight = APTThemePalette(
        preset: .systemAdaptive,
        isDark: false,
        canvasHex: "#F8F9FB",
        shellHex: "#F2F4F8",
        cardHex: "#FFFFFF",
        elevatedHex: "#F2F4F8",
        textPrimaryHex: "#14161C",
        textSecondaryHex: "#4B5262",
        textMutedHex: "#5E677A",
        borderCss: "rgba(15,23,42,0.08)",
        accentHex: "#1D4ED8",
        accentSolidHex: "#2563EB",
        accentForegroundHex: "#FFFFFF",
        okHex: "#166534",
        warnHex: "#9E4706",
        dangerHex: "#B91C1C",
        canvas: Color(hex: 0xF8F9FB),
        shell: Color(hex: 0xF2F4F8),
        card: Color(hex: 0xFFFFFF),
        elevated: Color(hex: 0xF2F4F8),
        border: Color(hex: 0x0F172A).opacity(0.08),
        strongBorder: Color(hex: 0x0F172A).opacity(0.14),
        textPrimary: Color(hex: 0x14161C),
        textSecondary: Color(hex: 0x4B5262),
        textMuted: Color(hex: 0x5E677A),
        accent: Color(hex: 0x1D4ED8),
        accentSolid: Color(hex: 0x2563EB),
        accentForeground: Color(hex: 0xFFFFFF),
        accentSoft: Color(hex: 0x1D4ED8).opacity(0.10),
        accentSoftAlpha: 0.10,
        ok: Color(hex: 0x166534),
        okSoft: Color(hex: 0x166534).opacity(0.10),
        okSoftAlpha: 0.10,
        warn: Color(hex: 0x9E4706),
        warnSoft: Color(hex: 0x9E4706).opacity(0.11),
        warnSoftAlpha: 0.11,
        danger: Color(hex: 0xB91C1C),
        dangerSoft: Color(hex: 0xB91C1C).opacity(0.11),
        dangerSoftAlpha: 0.11
    )

    private static let adaptiveDark = APTThemePalette(
        preset: .systemAdaptive,
        isDark: true,
        canvasHex: "#0F1117",
        shellHex: "#13161E",
        cardHex: "#161922",
        elevatedHex: "#1D212E",
        textPrimaryHex: "#F3F5FA",
        textSecondaryHex: "#A3ACC0",
        textMutedHex: "#8A94AA",
        borderCss: "rgba(255,255,255,0.08)",
        accentHex: "#60A5FA",
        accentSolidHex: "#2563EB",
        accentForegroundHex: "#FFFFFF",
        okHex: "#4ADE80",
        warnHex: "#FBBF24",
        dangerHex: "#F87171",
        canvas: Color(hex: 0x0F1117),
        shell: Color(hex: 0x13161E),
        card: Color(hex: 0x161922),
        elevated: Color(hex: 0x1D212E),
        border: Color.white.opacity(0.08),
        strongBorder: Color.white.opacity(0.15),
        textPrimary: Color(hex: 0xF3F5FA),
        textSecondary: Color(hex: 0xA3ACC0),
        textMuted: Color(hex: 0x8A94AA),
        accent: Color(hex: 0x60A5FA),
        accentSolid: Color(hex: 0x2563EB),
        accentForeground: Color(hex: 0xFFFFFF),
        accentSoft: Color(hex: 0x60A5FA).opacity(0.15),
        accentSoftAlpha: 0.15,
        ok: Color(hex: 0x4ADE80),
        okSoft: Color(hex: 0x4ADE80).opacity(0.14),
        okSoftAlpha: 0.14,
        warn: Color(hex: 0xFBBF24),
        warnSoft: Color(hex: 0xFBBF24).opacity(0.14),
        warnSoftAlpha: 0.14,
        danger: Color(hex: 0xF87171),
        dangerSoft: Color(hex: 0xF87171).opacity(0.14),
        dangerSoftAlpha: 0.14
    )
}

public enum APTContrastMath {
    private static func srgbChannels(hex: String) -> (r: Double, g: Double, b: Double)? {
        let clean = hex.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
        guard clean.count == 6, let value = UInt32(clean, radix: 16) else { return nil }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        return (r, g, b)
    }

    private static func relativeLuminance(r: Double, g: Double, b: Double) -> Double {
        func linearize(_ srgb: Double) -> Double {
            srgb <= 0.04045 ? (srgb / 12.92) : pow((srgb + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
    }

    public static func relativeLuminance(hex: String) -> Double? {
        guard let c = srgbChannels(hex: hex) else { return nil }
        return relativeLuminance(r: c.r, g: c.g, b: c.b)
    }

    public static func contrastRatio(hexA: String, hexB: String) -> Double? {
        guard let lumA = relativeLuminance(hex: hexA),
              let lumB = relativeLuminance(hex: hexB) else {
            return nil
        }
        let lighter = max(lumA, lumB)
        let darker = min(lumA, lumB)
        return (lighter + 0.05) / (darker + 0.05)
    }

    public static func blendedContrastRatio(
        foregroundHex: String,
        over backgroundHex: String,
        badgeAlpha: Double
    ) -> Double? {
        guard let fg = srgbChannels(hex: foregroundHex),
              let bg = srgbChannels(hex: backgroundHex) else {
            return nil
        }
        let a = min(1.0, max(0.0, badgeAlpha))
        let blendedR = fg.r * a + bg.r * (1.0 - a)
        let blendedG = fg.g * a + bg.g * (1.0 - a)
        let blendedB = fg.b * a + bg.b * (1.0 - a)
        let fgLum = relativeLuminance(r: fg.r, g: fg.g, b: fg.b)
        let bgLum = relativeLuminance(r: blendedR, g: blendedG, b: blendedB)
        let lighter = max(fgLum, bgLum)
        let darker = min(fgLum, bgLum)
        return (lighter + 0.05) / (darker + 0.05)
    }

    public static func contrastRatioOnTintedSurface(
        foregroundHex: String,
        tintHex: String,
        tintAlpha: Double,
        baseBackgroundHex: String
    ) -> Double? {
        guard let fg = srgbChannels(hex: foregroundHex),
              let tint = srgbChannels(hex: tintHex),
              let base = srgbChannels(hex: baseBackgroundHex) else {
            return nil
        }
        let a = min(1.0, max(0.0, tintAlpha))
        let surfaceR = tint.r * a + base.r * (1.0 - a)
        let surfaceG = tint.g * a + base.g * (1.0 - a)
        let surfaceB = tint.b * a + base.b * (1.0 - a)
        let fgLum = relativeLuminance(r: fg.r, g: fg.g, b: fg.b)
        let surfaceLum = relativeLuminance(r: surfaceR, g: surfaceG, b: surfaceB)
        let lighter = max(fgLum, surfaceLum)
        let darker = min(fgLum, surfaceLum)
        return (lighter + 0.05) / (darker + 0.05)
    }
}

@MainActor
@Observable
public final class APTThemeStore {
    private static let storageKey = "apt.remote.themePreset"
    private let userDefaults: UserDefaults

    public var preset: APTThemePreset {
        didSet {
            userDefaults.set(preset.rawValue, forKey: Self.storageKey)
        }
    }

    public var palette: APTThemePalette {
        preset.palette
    }

    public func palette(for systemColorScheme: ColorScheme) -> APTThemePalette {
        preset.palette(for: systemColorScheme)
    }

    public init(userDefaults: UserDefaults = .standard) {
        self.userDefaults = userDefaults
        if let raw = userDefaults.string(forKey: Self.storageKey),
           let loaded = APTThemePreset(rawValue: raw) {
            self.preset = loaded
        } else {
            self.preset = .systemAdaptive
        }
    }
}

private struct APTThemeEnvironmentKey: EnvironmentKey {
    static let defaultValue: APTThemePalette = APTThemePreset.systemAdaptive.palette(for: .light)
}

public extension EnvironmentValues {
    var aptTheme: APTThemePalette {
        get { self[APTThemeEnvironmentKey.self] }
        set { self[APTThemeEnvironmentKey.self] = newValue }
    }
}

public extension Color {
    init(hex: UInt32, alpha: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }
}

public struct APTProjectMonogramBadge: View {
    @Environment(\.aptTheme) private var theme

    public let title: String
    public let size: CGFloat

    public init(title: String, size: CGFloat = 28) {
        self.title = title
        self.size = size
    }

    private var initials: String {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "AP" }
        let asciiWords = clean.split { $0 == " " || $0 == "-" || $0 == "_" }
        if asciiWords.count >= 2 {
            let a = asciiWords[0].prefix(1)
            let b = asciiWords[1].prefix(1)
            return "\(a)\(b)".uppercased()
        }
        return String(clean.prefix(2)).uppercased()
    }

    private var colorPair: (fg: Color, bg: Color) {
        let palette: [(Color, Color, Color, Color)] = [
            (Color(hex: 0xB45309), Color(hex: 0xFEF3C7), Color(hex: 0xFBBF24), Color(hex: 0xFBBF24).opacity(0.18)),
            (Color(hex: 0x1D4ED8), Color(hex: 0xDBEAFE), Color(hex: 0x93C5FD), Color(hex: 0x60A5FA).opacity(0.18)),
            (Color(hex: 0x15803D), Color(hex: 0xDCFCE7), Color(hex: 0x86EFAC), Color(hex: 0x4ADE80).opacity(0.18)),
            (Color(hex: 0x6D28D9), Color(hex: 0xEDE9FE), Color(hex: 0xD8B4FE), Color(hex: 0xC084FC).opacity(0.18)),
        ]
        var hash = 0
        for scalar in title.unicodeScalars {
            hash = (hash &* 31 &+ Int(scalar.value)) & 0x7FFFFFFF
        }
        let item = palette[abs(hash) % palette.count]
        return theme.isDark ? (item.2, item.3) : (item.0, item.1)
    }

    public var body: some View {
        let colors = colorPair
        Text(initials)
            .font(.system(size: size * 0.40, weight: .bold, design: .rounded))
            .lineLimit(1)
            .minimumScaleFactor(0.75)
            .foregroundStyle(colors.fg)
            .frame(width: size, height: size)
            .background(
                RoundedRectangle(cornerRadius: size * 0.27, style: .continuous)
                    .fill(colors.bg)
            )
    }
}

public struct APTHairlineDivider: View {
    @Environment(\.aptTheme) private var theme
    private let leadingInset: CGFloat

    public init(leadingInset: CGFloat = 0) {
        self.leadingInset = leadingInset
    }

    public var body: some View {
        Rectangle()
            .fill(theme.border)
            .frame(height: 0.5)
            .padding(.leading, leadingInset)
    }
}

public extension View {
    func aptThemedListSurface(_ theme: APTThemePalette) -> some View {
        self
            .scrollContentBackground(.hidden)
            .background(theme.canvas.ignoresSafeArea())
    }

    @ViewBuilder
    func aptLiquidGlassCapsule(
        fallbackFill: Color,
        fallbackBorder: Color,
        interactive: Bool = false
    ) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            if interactive {
                self.glassEffect(.regular.interactive(), in: .capsule)
            } else {
                self.glassEffect(.regular, in: .capsule)
            }
        } else {
            self
                .background(.ultraThinMaterial, in: Capsule(style: .continuous))
                .background(Capsule(style: .continuous).fill(fallbackFill.opacity(0.28)))
                .overlay(
                    Capsule(style: .continuous)
                        .strokeBorder(
                            LinearGradient(
                                colors: [Color.white.opacity(0.38), fallbackBorder],
                                startPoint: .top,
                                endPoint: .bottom
                            ),
                            lineWidth: 0.75
                        )
                )
        }
        #else
        self
            .background(.ultraThinMaterial, in: Capsule(style: .continuous))
            .background(Capsule(style: .continuous).fill(fallbackFill.opacity(0.28)))
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(
                        LinearGradient(
                            colors: [Color.white.opacity(0.38), fallbackBorder],
                            startPoint: .top,
                            endPoint: .bottom
                        ),
                        lineWidth: 0.75
                    )
            )
        #endif
    }

    @ViewBuilder
    func aptLiquidGlassRoundedRect(
        cornerRadius: CGFloat = 22,
        fallbackFill: Color,
        fallbackBorder: Color
    ) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular, in: .rect(cornerRadius: cornerRadius))
        } else {
            self
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                .background(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).fill(fallbackFill.opacity(0.30)))
                .overlay(
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(
                            LinearGradient(
                                colors: [Color.white.opacity(0.34), fallbackBorder],
                                startPoint: .top,
                                endPoint: .bottom
                            ),
                            lineWidth: 0.75
                        )
                )
        }
        #else
        self
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .background(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).fill(fallbackFill.opacity(0.30)))
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(
                        LinearGradient(
                            colors: [Color.white.opacity(0.34), fallbackBorder],
                            startPoint: .top,
                            endPoint: .bottom
                        ),
                        lineWidth: 0.75
                    )
            )
        #endif
    }

    @ViewBuilder
    func aptTabBarMinimizeOnScrollDown() -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            self.tabBarMinimizeBehavior(.onScrollDown)
        } else {
            self
                .toolbarBackground(.ultraThinMaterial, for: .tabBar)
                .toolbarBackground(.visible, for: .tabBar)
        }
        #else
        self
            .toolbarBackground(.ultraThinMaterial, for: .tabBar)
            .toolbarBackground(.visible, for: .tabBar)
        #endif
    }
}

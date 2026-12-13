import Foundation
import Observation
import SwiftUI

public enum APTThemePreset: String, CaseIterable, Identifiable, Codable, Sendable {
    case t3Dark = "t3_dark"
    case t3Light = "t3_light"
    case t3Grove = "t3_grove"
    case aptSky = "apt_sky"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .t3Dark: return "T3 暗黑"
        case .t3Light: return "T3 极简浅色"
        case .t3Grove: return "T3 Grove"
        case .aptSky: return "APT 原生蓝"
        }
    }

    public var palette: APTThemePalette {
        APTThemePalette.forPreset(self)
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
    public let accentSoft: Color
    public let ok: Color
    public let okSoft: Color
    public let warn: Color
    public let warnSoft: Color
    public let danger: Color
    public let dangerSoft: Color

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

    public static func forPreset(_ preset: APTThemePreset) -> APTThemePalette {
        switch preset {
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
                textMutedHex: "#71717A",
                borderCss: "rgba(255,255,255,0.085)",
                accentHex: "#818CF8",
                accentSolidHex: "#6366F1",
                accentForegroundHex: "#FFFFFF",
                canvas: Color(hex: 0x16161A),
                shell: Color(hex: 0x111114),
                card: Color(hex: 0x1E1E23),
                elevated: Color(hex: 0x26262D),
                border: Color.white.opacity(0.085),
                strongBorder: Color.white.opacity(0.16),
                textPrimary: Color(hex: 0xECEEF4),
                textSecondary: Color(hex: 0xA1A1AA),
                textMuted: Color(hex: 0x71717A),
                accent: Color(hex: 0x818CF8),
                accentSolid: Color(hex: 0x6366F1),
                accentSoft: Color(hex: 0x818CF8).opacity(0.15),
                ok: Color(hex: 0x34D399),
                okSoft: Color(hex: 0x34D399).opacity(0.15),
                warn: Color(hex: 0xF59E0B),
                warnSoft: Color(hex: 0xF59E0B).opacity(0.15),
                danger: Color(hex: 0xF87171),
                dangerSoft: Color(hex: 0xF87171).opacity(0.15)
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
                textMutedHex: "#71717A",
                borderCss: "rgba(24,24,27,0.09)",
                accentHex: "#4F46E5",
                accentSolidHex: "#4338CA",
                accentForegroundHex: "#FFFFFF",
                canvas: Color(hex: 0xFFFFFF),
                shell: Color(hex: 0xF4F4F6),
                card: Color(hex: 0xF7F7F9),
                elevated: Color(hex: 0xEDEDF1),
                border: Color(hex: 0x18181B).opacity(0.09),
                strongBorder: Color(hex: 0x18181B).opacity(0.18),
                textPrimary: Color(hex: 0x18181B),
                textSecondary: Color(hex: 0x52525B),
                textMuted: Color(hex: 0x71717A),
                accent: Color(hex: 0x4F46E5),
                accentSolid: Color(hex: 0x4338CA),
                accentSoft: Color(hex: 0x4F46E5).opacity(0.11),
                ok: Color(hex: 0x059669),
                okSoft: Color(hex: 0x059669).opacity(0.12),
                warn: Color(hex: 0xB45309),
                warnSoft: Color(hex: 0xB45309).opacity(0.12),
                danger: Color(hex: 0xDC2626),
                dangerSoft: Color(hex: 0xDC2626).opacity(0.11)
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
                textSecondaryHex: "#A7F3D0",
                textMutedHex: "#6EE7B7",
                borderCss: "rgba(214,245,230,0.09)",
                accentHex: "#34D399",
                accentSolidHex: "#10B981",
                accentForegroundHex: "#081C15",
                canvas: Color(hex: 0x131C18),
                shell: Color(hex: 0x0F1613),
                card: Color(hex: 0x1A2520),
                elevated: Color(hex: 0x223029),
                border: Color(hex: 0xD6F5E6).opacity(0.09),
                strongBorder: Color(hex: 0xD6F5E6).opacity(0.18),
                textPrimary: Color(hex: 0xECFDF5),
                textSecondary: Color(hex: 0xA7F3D0).opacity(0.80),
                textMuted: Color(hex: 0x6EE7B7).opacity(0.58),
                accent: Color(hex: 0x34D399),
                accentSolid: Color(hex: 0x10B981),
                accentSoft: Color(hex: 0x34D399).opacity(0.15),
                ok: Color(hex: 0x34D399),
                okSoft: Color(hex: 0x34D399).opacity(0.16),
                warn: Color(hex: 0xFBBF24),
                warnSoft: Color(hex: 0xFBBF24).opacity(0.15),
                danger: Color(hex: 0xF87171),
                dangerSoft: Color(hex: 0xF87171).opacity(0.15)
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
                textMutedHex: "#8E95A2",
                borderCss: "rgba(243,244,246,0.11)",
                accentHex: "#8AB4F8",
                accentSolidHex: "#3B82F6",
                accentForegroundHex: "#0B1220",
                canvas: Color(hex: 0x131416),
                shell: Color(hex: 0x111214),
                card: Color(hex: 0x1C1E22),
                elevated: Color(hex: 0x25282E),
                border: Color(hex: 0xF3F4F6).opacity(0.11),
                strongBorder: Color(hex: 0xF3F4F6).opacity(0.20),
                textPrimary: Color(hex: 0xF3F4F6),
                textSecondary: Color(hex: 0xC4C8D0),
                textMuted: Color(hex: 0x8E95A2),
                accent: Color(hex: 0x8AB4F8),
                accentSolid: Color(hex: 0x3B82F6),
                accentSoft: Color(hex: 0x8AB4F8).opacity(0.15),
                ok: Color(hex: 0x7AAE66),
                okSoft: Color(hex: 0x7AAE66).opacity(0.16),
                warn: Color(hex: 0xF59E0B),
                warnSoft: Color(hex: 0xF59E0B).opacity(0.15),
                danger: Color(hex: 0xF28B82),
                dangerSoft: Color(hex: 0xF28B82).opacity(0.15)
            )
        }
    }
}

@MainActor
@Observable
public final class APTThemeStore {
    private static let storageKey = "apt.remote.themePreset"

    public var preset: APTThemePreset {
        didSet {
            UserDefaults.standard.set(preset.rawValue, forKey: Self.storageKey)
        }
    }

    public var palette: APTThemePalette {
        preset.palette
    }

    public init(userDefaults: UserDefaults = .standard) {
        if let raw = userDefaults.string(forKey: Self.storageKey),
           let loaded = APTThemePreset(rawValue: raw) {
            self.preset = loaded
        } else {
            self.preset = .t3Dark
        }
    }
}

private struct APTThemeEnvironmentKey: EnvironmentKey {
    static let defaultValue: APTThemePalette = APTThemePreset.t3Dark.palette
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

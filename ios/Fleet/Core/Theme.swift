import SwiftUI
import UIKit

/// The Fleet web UI's default palette ("suite": warm neutrals, terracotta accent; web/ui/src/suite/
/// palette-suite.css), light and dark. Keep in step with that file.
enum Theme {
    private static func c(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .dark ? ui(dark) : ui(light) })
    }
    private static func ui(_ hex: UInt32) -> UIColor {
        UIColor(red: CGFloat(hex >> 16 & 0xff) / 255, green: CGFloat(hex >> 8 & 0xff) / 255,
                blue: CGFloat(hex & 0xff) / 255, alpha: 1)
    }

    static let background = c(0xfbfbfa, 0x17181a)
    static let foreground = c(0x1c1c1a, 0xe9e8e4)
    static let card = c(0xf1f0ec, 0x1e2022)
    static let popover = c(0xffffff, 0x1e2022)
    static let primary = c(0xa14a2a, 0xe39a6f)
    static let primaryForeground = c(0xfffaf4, 0x17181a)
    static let muted = c(0xe9e7e1, 0x26282b)
    static let mutedForeground = c(0x5c5c55, 0xaaaaa5)
    static let accent = c(0xf1dccb, 0x3b2b21)
    static let destructive = c(0xa63d33, 0xe08a7e)
    static let border = c(0xe6e5e0, 0x2c2f32)
    static let input = c(0xcfcec7, 0x3d4145)

    static let waiting = c(0x976000, 0xe0b04e)
    static let busy = c(0x1f7a4d, 0x6dc08c)
    static let idle = c(0x5c5c55, 0xaaaaa5)
    static let unknown = c(0x74746d, 0x8a8a84)
    static let dimmer = c(0x74746d, 0x8a8a84)
    /// Tailwind hues the web uses for the signal chips: Back (sky), Done (emerald), Lead (yellow).
    static let sky = c(0x0369a1, 0x7dd3fc)
    static let emerald = c(0x047857, 0x34d399)
    static let gold = c(0xa16207, 0xfde047)

    /// Hosts get one of four colours, as on the web.
    static let hosts = [c(0x6d4fc9, 0xc9b6ff), c(0xa15c00, 0xffd28a), c(0x0f7890, 0x8fd8e8), c(0xb8386a, 0xf2a7c3)]
}

enum Appearance: String, CaseIterable, Identifiable {
    case dark, light, system
    var id: String { rawValue }
    var label: String { rawValue.capitalized }
    var icon: String { self == .dark ? "moon.fill" : self == .light ? "sun.max.fill" : "circle.lefthalf.filled" }
    var scheme: ColorScheme? { self == .dark ? .dark : self == .light ? .light : nil }
}

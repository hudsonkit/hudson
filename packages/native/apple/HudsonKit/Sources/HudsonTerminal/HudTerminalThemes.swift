import Termini

/// The terminal themes Hudson ships.
///
/// A host lists them, stores a theme's `id`, and finds it again with
/// `theme(id:)`. Themes the host or its users define sit beside these; they
/// are plain `TerminiTerminalTheme` values, which are `Codable`. Termini
/// applies whichever theme the host passes in.
public enum HudTerminalThemes {
    /// Dark default: graphite surfaces with cyan, teal, blue and emerald accents.
    public static let graphite = TerminiTerminalTheme.hudsonGraphite
    /// Light default for windows in light mode.
    public static let paper = TerminiTerminalTheme.hudsonPaper

    public static let midnightBloom = TerminiTerminalTheme(
        id: "midnight-bloom",
        name: "Midnight Bloom",
        colorScheme: .dark,
        background: .init(hex: 0x0D1321),
        foreground: .init(hex: 0xE6EDF7),
        cursor: .init(hex: 0xFF8A5B),
        selectionBackground: .init(hex: 0x243B53),
        selectionForeground: .init(hex: 0xF8FBFF),
        ansiPalette: [
            .init(hex: 0x172033), .init(hex: 0xFF6B6B), .init(hex: 0x8ED081), .init(hex: 0xFFD166),
            .init(hex: 0x65AFFF), .init(hex: 0xC792EA), .init(hex: 0x63D2FF), .init(hex: 0xD8E1F0),
            .init(hex: 0x41516E), .init(hex: 0xFF9C8F), .init(hex: 0xB5E48C), .init(hex: 0xFFE29A),
            .init(hex: 0x90C2FF), .init(hex: 0xE0AAFF), .init(hex: 0x9BE7FF), .init(hex: 0xFFFFFF)
        ]
    )

    public static let emberGlow = TerminiTerminalTheme(
        id: "ember-glow",
        name: "Ember Glow",
        colorScheme: .dark,
        background: .init(hex: 0x1A120F),
        foreground: .init(hex: 0xF7E7D7),
        cursor: .init(hex: 0xFFB36A),
        selectionBackground: .init(hex: 0x5D2E1E),
        selectionForeground: .init(hex: 0xFFF7ED),
        ansiPalette: [
            .init(hex: 0x241714), .init(hex: 0xE76F51), .init(hex: 0x7FB069), .init(hex: 0xF4A261),
            .init(hex: 0x4EA8DE), .init(hex: 0xB07BAC), .init(hex: 0x4FD1C5), .init(hex: 0xE9D8C7),
            .init(hex: 0x6C4A3D), .init(hex: 0xFF9770), .init(hex: 0x9AD576), .init(hex: 0xFFCC80),
            .init(hex: 0x74C0FC), .init(hex: 0xD0A5DB), .init(hex: 0x7BE0D6), .init(hex: 0xFFF5EB)
        ]
    )

    public static let jadeNight = TerminiTerminalTheme(
        id: "jade-night",
        name: "Jade Night",
        colorScheme: .dark,
        background: .init(hex: 0x071A1F),
        foreground: .init(hex: 0xDCF7F3),
        cursor: .init(hex: 0x6CE5B1),
        selectionBackground: .init(hex: 0x124D5F),
        selectionForeground: .init(hex: 0xF2FFFD),
        ansiPalette: [
            .init(hex: 0x10282E), .init(hex: 0xF07178), .init(hex: 0x6CE5B1), .init(hex: 0xF6C177),
            .init(hex: 0x5BC0EB), .init(hex: 0xC792EA), .init(hex: 0x4FD1C5), .init(hex: 0xC7ECE5),
            .init(hex: 0x35535A), .init(hex: 0xFF9EAA), .init(hex: 0x9CF3CB), .init(hex: 0xFFD7A5),
            .init(hex: 0x8ED8F8), .init(hex: 0xE0B8FF), .init(hex: 0x8AE8DD), .init(hex: 0xF7FFFE)
        ]
    )

    public static let paperLantern = TerminiTerminalTheme(
        id: "paper-lantern",
        name: "Paper Lantern",
        colorScheme: .light,
        background: .init(hex: 0xFFF8EC),
        foreground: .init(hex: 0x332A1F),
        cursor: .init(hex: 0xD94841),
        selectionBackground: .init(hex: 0xF7D7A8),
        selectionForeground: .init(hex: 0x23180F),
        ansiPalette: [
            .init(hex: 0x3F352A), .init(hex: 0xC8553D), .init(hex: 0x5D8A4A), .init(hex: 0xC9941E),
            .init(hex: 0x2F6DA3), .init(hex: 0x8C5E99), .init(hex: 0x287D8E), .init(hex: 0xE3D6C4),
            .init(hex: 0x7D6A58), .init(hex: 0xE07A5F), .init(hex: 0x7FB069), .init(hex: 0xE9C46A),
            .init(hex: 0x5A8FC2), .init(hex: 0xB084CC), .init(hex: 0x4FB0C6), .init(hex: 0xFFFDF8)
        ]
    )

    public static let blueprint = TerminiTerminalTheme(
        id: "blueprint",
        name: "Blueprint",
        colorScheme: .light,
        background: .init(hex: 0xF3F8FF),
        foreground: .init(hex: 0x16324F),
        cursor: .init(hex: 0x2563EB),
        selectionBackground: .init(hex: 0xCFE1FF),
        selectionForeground: .init(hex: 0x0F2236),
        ansiPalette: [
            .init(hex: 0x23384D), .init(hex: 0xD94F4F), .init(hex: 0x2F855A), .init(hex: 0xC48A12),
            .init(hex: 0x2563EB), .init(hex: 0x8B5CF6), .init(hex: 0x0F9FB6), .init(hex: 0xDCE7F5),
            .init(hex: 0x5C7690), .init(hex: 0xF97373), .init(hex: 0x4EB37D), .init(hex: 0xE8B948),
            .init(hex: 0x5B8CFF), .init(hex: 0xB692FF), .init(hex: 0x59C6D9), .init(hex: 0xFFFFFF)
        ]
    )

    /// Every theme Hudson ships: the two defaults first, then the rest.
    public static let all: [TerminiTerminalTheme] = [
        graphite, paper, midnightBloom, emberGlow, jadeNight, paperLantern, blueprint,
    ]

    /// The default for a color scheme: Graphite when dark, Paper when light.
    public static func standard(for colorScheme: TerminiTerminalColorScheme) -> TerminiTerminalTheme {
        colorScheme == .dark ? graphite : paper
    }

    /// The shipped theme with this id, if there is one.
    public static func theme(id: String) -> TerminiTerminalTheme? {
        all.first { $0.id == id }
    }
}

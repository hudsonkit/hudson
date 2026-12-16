import XCTest
import Termini
@testable import HudsonTerminal

final class HudTerminalThemesTests: XCTestCase {
    func testShippedThemesHaveUniqueIDsAndFullPalettes() {
        let ids = HudTerminalThemes.all.map(\.id)
        XCTAssertEqual(Set(ids).count, ids.count)
        for theme in HudTerminalThemes.all {
            XCTAssertEqual(theme.ansiPalette.count, 16, theme.id)
            XCTAssertFalse(theme.name.isEmpty, theme.id)
        }
    }

    func testStoredIDsStillResolve() {
        // Ids that hosts have already stored, including the ones Termini used
        // when it shipped these themes.
        for id in ["hudson-graphite", "hudson-paper", "midnight-bloom", "ember-glow", "jade-night", "paper-lantern", "blueprint"] {
            XCTAssertEqual(HudTerminalThemes.theme(id: id)?.id, id)
        }
        XCTAssertNil(HudTerminalThemes.theme(id: "no-such-theme"))
    }

    func testStandardFollowsTheColorScheme() {
        XCTAssertEqual(HudTerminalThemes.standard(for: .dark), .hudsonGraphite)
        XCTAssertEqual(HudTerminalThemes.standard(for: .light), .hudsonPaper)
    }

    func testThemesRoundTripAsJSON() throws {
        for theme in HudTerminalThemes.all {
            let data = try JSONEncoder().encode(theme)
            XCTAssertEqual(try JSONDecoder().decode(TerminiTerminalTheme.self, from: data), theme)
        }
    }
}

import Foundation
import Testing
@testable import HudsonUIWeb

@Suite("HudElementPicker")
struct HudElementPickerTests {
    @Test func validatesOnlyPortableFields() throws {
        let url = URL(string: "https://user:pass@fixture.test/page?token=private#hash")
        let bounds = ["x": 40, "y": 60, "width": 160, "height": 48]
        func pick(_ overrides: [String: Any] = [:], at base: URL? = nil) -> HudElementPick? {
            let fields: [String: Any] = [
                "tagName": "button", "selector": "#save", "role": "button", "accessibleName": "Save",
                "rect": bounds, "htmlSnippet": "private", "value": "private",
            ]
            return HudElementPick.validated([
                "target": fields.merging(overrides) { _, new in new },
                "page": ["url": "https://untrusted.test/"],
            ], url: base ?? url)
        }
        let picked = try #require(pick())
        #expect(picked.page.url == "https://fixture.test/page")
        #expect(!String(decoding: try JSONEncoder().encode(picked), as: UTF8.self).contains("private"))
        #expect(pick(at: URL(fileURLWithPath: "/private/local.html"))?.page.url == "")
        #expect(pick(["tagName": "textarea"])?.target.accessibleName == nil)
        #expect(pick(["accessibleName": "Bearer secret"])?.target.accessibleName == nil)
        #expect(pick(["selector": "[data-testid=\"save\"]"]) != nil)
        #expect(pick(["selector": "div:nth-of-type(2) > button"]) != nil)
        for bad in ["", "#password", "#x, body", "[value=\"private\"]", String(repeating: "x", count: 701)] {
            #expect(pick(["selector": bad]) == nil)
        }
        for bad in [0, -1, 10000001, true, "20"] as [Any] {
            var rect = bounds as [String: Any]
            rect["width"] = bad
            #expect(pick(["rect": rect]) == nil)
        }
    }
}

#if os(macOS)
import AppKit
import WebKit

extension HudElementPickerTests {
    @Test @MainActor func picksButtonWithoutActivatingIt() async throws {
        _ = NSApplication.shared
        let frame = NSRect(x: 0, y: 0, width: 500, height: 320)
        let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let page = WKWebView(frame: frame, configuration: config)
        window.contentView = page
        let url = try #require(URL(string: "https://fixture.test/page?token=private#hash"))
        page.loadHTMLString("""
            <!doctype html><meta charset="utf-8"><style>*{margin:0}button{position:absolute;left:40px;top:60px;width:160px;height:48px}</style><button id="save" onclick="window.clicked=true">Save</button><input type="password" value="private">
            """, baseURL: url)
        for _ in 0..<200 {
            if page.url == url && !page.isLoading { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(page.url == url && !page.isLoading)
        let picker = HudElementPicker()
        var replies: [HudElementPick?] = []
        func start() { picker.pick(in: page) { replies.append($0) } }
        start()
        start()
        #expect(replies == [nil])
        let world = WKContentWorld.world(name: "com.hudsonkit.element-picker")
        func overlayActive() async throws -> Bool {
            try await withCheckedThrowingContinuation { continuation in
                page.evaluateJavaScript("!!window.__hudsonGrab", in: nil, in: world) { result in
                    continuation.resume(with: result.map { $0 as? Bool == true })
                }
            }
        }
        let active = try await overlayActive()
        try #require(active)
        let exposed = try await page.evaluateJavaScript("!!window.__hudsonGrab")
        #expect(exposed as? Bool == false)
        // Route actual AppKit input directly to WebKit. Never show the window
        // or touch the user's pointer, keyboard, clipboard or browsing profile.
        let point = page.convert(NSPoint(x: 100, y: 82), to: nil)
        for kind in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(
                with: kind, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1
            ))
            if kind == .leftMouseDown { page.mouseDown(with: event) }
            else { page.mouseUp(with: event) }
        }
        for _ in 0..<100 {
            if !picker.isPicking { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(replies.count == 2)
        let result = try #require(replies[1])
        #expect(result.page.url == "https://fixture.test/page")
        #expect(result.target.tagName == "button")
        #expect(result.target.selector == "#save")
        #expect(result.target.role == "button")
        #expect(result.target.accessibleName == "Save")
        #expect(result.target.rect == .init(x: 40, y: 60, width: 160, height: 48))
        let clicked = try await page.evaluateJavaScript("!!window.clicked || !!document.querySelector('[data-hudson-grab]')")
        #expect(clicked as? Bool == false)
        start()
        _ = try await page.evaluateJavaScript("location.hash = 'elsewhere'")
        for _ in 0..<100 {
            if !picker.isPicking { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(!picker.isPicking)
        start()
        picker.cancel()
        picker.cancel()
        let stale = try await overlayActive()
        #expect(!stale)
        #expect(replies == [nil, result, nil, nil])
    }
}
#endif

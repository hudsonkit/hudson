import Foundation
import WebKit

/// A user-picked element in the main document. Coordinates are viewport CSS pixels.
/// The selector is descriptive, never permission to execute code in the page.
public struct HudElementPick: Codable, Equatable, Sendable {
    public struct Page: Codable, Equatable, Sendable {
        /// HTTP(S) URL without credentials, query, or fragment. Empty for local documents.
        public let url: String
    }

    public struct Rect: Codable, Equatable, Sendable {
        public let x, y, width, height: Double
    }

    public struct Target: Codable, Equatable, Sendable {
        public let tagName, selector: String
        public let role, accessibleName: String?
        public let rect: Rect

        public func encode(to encoder: Encoder) throws {
            // The bridge represents absent role and name as explicit nulls.
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(tagName, forKey: .tagName)
            try container.encode(selector, forKey: .selector)
            try container.encode(role, forKey: .role)
            try container.encode(accessibleName, forKey: .accessibleName)
            try container.encode(rect, forKey: .rect)
        }
    }

    public let page: Page
    public let target: Target

    // Keep in sync with clampElementPick in @hudsonkit/electron. Decode only
    // the bounded target fields and obtain the URL from the host.
    static func validated(_ value: Any?, url: URL?) -> Self? {
        guard let raw = (value as? [String: Any])?["target"] as? [String: Any],
              JSONSerialization.isValidJSONObject(raw),
              let data = try? JSONSerialization.data(withJSONObject: raw),
              let t = try? JSONDecoder().decode(Target.self, from: data),
              t.tagName.wholeMatch(of: #/[a-z][a-z0-9-]{0,79}/#) != nil,
              t.selector.utf16.count <= 700, !sensitive(t.selector),
              validSelector(t.selector),
              [t.rect.x, t.rect.y, t.rect.width, t.rect.height].allSatisfy({ $0.isFinite && abs($0) <= 1e7 }),
              t.rect.width > 0, t.rect.height > 0 else { return nil }

        let role = t.role.flatMap {
            $0.wholeMatch(of: #/[a-z][a-z0-9-]{0,39}/#) != nil && !sensitive($0) ? $0 : nil
        }
        let name = t.accessibleName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let allowName = !name.isEmpty && name.utf16.count <= 200 && !sensitive(name)
            && name.firstMatch(of: #/[\x00-\x1f\x7f<>?]/#) == nil
            && !["input", "textarea", "select", "option"].contains(t.tagName)
        return Self(
            page: Page(url: cleanURL(url)),
            target: Target(tagName: t.tagName, selector: t.selector, role: role,
                           accessibleName: allowName ? name : nil, rect: t.rect)
        )
    }

    private static func validSelector(_ selector: String) -> Bool {
        if selector.wholeMatch(of: #/#[A-Za-z_][A-Za-z0-9_-]{0,79}/#) != nil ||
            selector.wholeMatch(of: #/\[data-testid="[A-Za-z_][A-Za-z0-9_-]{0,79}"\]/#) != nil {
            return true
        }
        let parts = selector.components(separatedBy: " > ")
        return parts.count <= 16 && parts.allSatisfy {
            $0.wholeMatch(of: #/[A-Za-z][A-Za-z0-9-]{0,79}(?::nth-of-type\([1-9][0-9]*\))?/#) != nil
        }
    }

    private static func sensitive(_ value: String) -> Bool {
        let lower = value.lowercased()
        return ["token", "secret", "password", "passwd", "api_key", "apikey", "bearer ",
                "session=", "sk-", "ghp_", "xox"].contains { lower.contains($0) }
    }

    private static func cleanURL(_ url: URL?) -> String {
        guard let url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host, !host.isEmpty else { return "" }
        parts.user = nil
        parts.password = nil
        parts.query = nil
        parts.fragment = nil
        if parts.path.isEmpty { parts.path = "/" }
        let result = parts.string ?? ""
        return result.utf16.count <= 2048 ? result : ""
    }
}

/// Own one picker per browser pane. Cancel when hiding, closing, or losing the
/// page process. No script handler, page-world callback or debugger is installed.
@MainActor
public final class HudElementPicker {
    private static let world = WKContentWorld.world(name: "com.hudsonkit.element-picker")

    @MainActor
    private final class Request {
        let id = UUID().uuidString
        weak var page: WKWebView?
        let url: URL?
        let completion: @MainActor (HudElementPick?) -> Void
        var observations: [NSKeyValueObservation] = []

        init(page: WKWebView, completion: @escaping @MainActor (HudElementPick?) -> Void) {
            self.page = page
            self.url = page.url
            self.completion = completion
        }
    }

    private var active: Request?
    public var isPicking: Bool { active != nil }

    public init() {}

    isolated deinit { cancel() }

    public func pick(in page: WKWebView, completion: @escaping @MainActor (HudElementPick?) -> Void) {
        cancel()
        guard active == nil, !page.isLoading else { completion(nil); return }
        let request = Request(page: page, completion: completion)
        active = request
        // WKWebView sends both observations on the main thread. Invalidate
        // synchronously, including same-document navigation and same-URL reload.
        request.observations = [
            page.observe(\.url) { [weak self, weak request] page, _ in
                MainActor.assumeIsolated {
                    if let request, self?.active === request, page.url != request.url { self?.cancel() }
                }
            },
            page.observe(\.isLoading) { [weak self, weak request] page, _ in
                MainActor.assumeIsolated {
                    if let request, self?.active === request, page.isLoading { self?.cancel() }
                }
            },
        ]
        page.callAsyncJavaScript(HudElementPickScript.start, arguments: ["requestId": request.id],
                                 in: nil, in: Self.world) { [weak self, weak request] result in
            guard let self, let request, active === request else { return }
            guard let page = request.page, !page.isLoading, page.url == request.url,
                  case let .success(value) = result else { cancel(); return }
            active = nil
            request.observations.removeAll()
            request.completion(HudElementPick.validated(value, url: request.url))
        }
    }

    public func cancel() {
        guard let request = active else { return }
        active = nil
        request.observations.removeAll()
        request.page?.callAsyncJavaScript(HudElementPickScript.cancel, arguments: ["requestId": request.id],
                                         in: nil, in: Self.world, completionHandler: nil)
        request.completion(nil)
    }
}

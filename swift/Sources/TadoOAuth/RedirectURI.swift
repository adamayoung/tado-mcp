public import Foundation
import TadoKit

/// A place we may send an authorization code: a redirect URI that `RedirectRules` let through.
public struct RedirectURI: Sendable, Equatable {
    public let text: String
    /// Scheme, host and any unusual port, as browsers write an origin.
    public let origin: String
    /// What to call it on the sign-in page.
    public let displayName: String
    /// Whether it leads to an app on the user's own computer.
    public let isLoopback: Bool

    /// The URI with these fields in its query, replacing any of the same name.
    func adding(_ fields: [URLForm.Field]) -> String {
        let target = text.prefix { $0 != "#" }
        let page = target.prefix { $0 != "?" }
        var query = URLForm(encoded: target.dropFirst(page.count + 1))
        for field in fields { query.set(field.name, field.value) }
        return "\(page)\(page == origin ? "/" : "")?\(query.encoded)"
    }
}

/// Which redirect URIs apps may use: the configured ones exactly, and any port and path on the
/// user's own computer over http (RFC 8252 section 7.3).
///
/// The question is always where a *browser* would go, and Foundation doesn't read URLs as browsers
/// do: it takes the host of `http://127.0.0.1:80\@evil.example/` to be `evil.example`, where a browser
/// goes to `127.0.0.1`, and other inputs differ the other way. So no URL parser is asked here.
/// Configured URIs are compared whole, and a loopback one must be spelt in the one plain way that
/// every parser reads alike. That's stricter than the TypeScript server, never looser.
public struct RedirectRules: Sendable {
    private let configured: [String: RedirectURI]

    public init(configured: [String]) {
        self.configured = configured.reduce(into: [:]) { known, text in
            guard let url = URLComponents(string: text), let origin = webOrigin(url), let host = url.host else {
                return
            }
            known[text] = RedirectURI(text: text, origin: origin, displayName: host, isLoopback: false)
        }
    }

    public func allowed(_ text: String) -> RedirectURI? {
        // Also what makes comparing strings safe: Swift calls canonically equivalent strings equal, and
        // some characters are equivalent to an ASCII one (U+212A, the kelvin sign, to K).
        guard text.utf8.allSatisfy(Self.isPlain) else { return nil }
        return configured[text] ?? Loopback(text)?.redirect
    }

    /// The URI to answer at, if it's allowed and the app registered it. Apps on this computer listen on
    /// whichever port is free, so for those the port may differ from the registered one.
    func matching(_ requested: String, registered: [String]) -> RedirectURI? {
        guard let redirect = allowed(requested) else { return nil }
        if registered.contains(requested) { return redirect }
        guard let loopback = Loopback(requested) else { return nil }
        return registered.contains { Loopback($0)?.target == loopback.target } ? redirect : nil
    }

    /// The characters RFC 3986 lets a URI hold. No spaces, controls, quotes or backslashes.
    private static func isPlain(_ byte: UInt8) -> Bool {
        switch byte {
        case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
            UInt8(ascii: "0")...UInt8(ascii: "9"):
            true
        default: "-._~:/?#[]@!$&'()*+,;=%".utf8.contains(byte)
        }
    }

    /// `http://`, one of three hosts, maybe a port, then a path or query. Nothing else.
    private struct Loopback {
        static let hosts = ["localhost", "127.0.0.1", "[::1]"]
        static let scheme = "http://"
        static let maxLength = 512

        struct Target: Equatable {
            let host: String
            let pathAndQuery: String
        }

        let target: Target
        let redirect: RedirectURI

        init?(_ text: String) {
            guard text.utf8.count <= Self.maxLength, text.hasPrefix(Self.scheme), !text.contains("#"),
                text.utf8.allSatisfy(RedirectRules.isPlain)
            else { return nil }
            let rest = text.dropFirst(Self.scheme.count)
            // Whatever comes before the first / or ? is the host and port, so a user part (`localhost@evil`)
            // or a longer name (`localhost.evil`) can't match below.
            let authority = rest.prefix { $0 != "/" && $0 != "?" }
            guard let host = Self.hosts.first(where: authority.hasPrefix) else { return nil }
            let port = authority.dropFirst(host.count)
            guard port.isEmpty || Self.isPort(port) else { return nil }

            let path = rest.dropFirst(authority.count)
            target = Target(host: host, pathAndQuery: path.hasPrefix("/") ? String(path) : "/\(path)")
            let address = "\(host)\(port == ":80" ? "" : port)"
            redirect = RedirectURI(text: text, origin: "http://\(address)", displayName: address, isLoopback: true)
        }

        private static func isPort(_ text: Substring) -> Bool {
            let digits = text.dropFirst()
            return text.first == ":" && digits.utf8.allSatisfy { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }
                && digits.first != "0" && UInt16(digits) != nil
        }
    }
}

/// A web address's origin as browsers write it: lower case, and no default port. Nil if it isn't http
/// or https. For addresses from our own settings, or to compare with one; never to decide where a
/// browser would go.
public func webOrigin(_ url: URLComponents) -> String? {
    guard let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
        let host = url.host?.lowercased(), !host.isEmpty
    else { return nil }
    let port = url.port.flatMap { $0 == (scheme == "https" ? 443 : 80) ? nil : ":\($0)" } ?? ""
    return "\(scheme)://\(host)\(port)"
}

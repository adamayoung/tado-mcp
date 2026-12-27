import TadoKit
import Testing

@testable import TadoOAuth

struct RedirectURITests {
    static let claude = "https://claude.ai/api/mcp/auth_callback"
    let rules = RedirectRules(configured: [claude, "https://app.example.com/cb?x=1", "https://bare.example.com"])

    @Test(arguments: [
        (claude, "https://claude.ai", "claude.ai", false),
        ("https://app.example.com/cb?x=1", "https://app.example.com", "app.example.com", false),
        ("http://localhost/callback", "http://localhost", "localhost", true),
        ("http://localhost:3118/callback?from=app", "http://localhost:3118", "localhost:3118", true),
        ("http://127.0.0.1:80/", "http://127.0.0.1", "127.0.0.1", true),
        ("http://127.0.0.1:65535", "http://127.0.0.1:65535", "127.0.0.1:65535", true),
        ("http://[::1]:8080/cb", "http://[::1]:8080", "[::1]:8080", true),
        ("http://localhost/@evil.example/", "http://localhost", "localhost", true),
        ("http://localhost?next=http://evil.example", "http://localhost", "localhost", true),
    ])
    func `allows`(text: String, origin: String, name: String, loopback: Bool) throws {
        let redirect = try #require(rules.allowed(text))
        #expect(redirect.text == text)
        #expect(redirect.origin == origin)
        #expect(redirect.displayName == name)
        #expect(redirect.isLoopback == loopback)
    }

    @Test(arguments: [
        // Not quite a configured one.
        "\(claude)/", "\(claude)?next=x", "\(claude)#x", " \(claude)", "https://CLAUDE.ai/api/mcp/auth_callback",
        "http://claude.ai/api/mcp/auth_callback", "https://claude.ai.evil.example/api/mcp/auth_callback",
        "https://claude.ai", "https://app.example.com/cb",
        // The same to Swift's `==`, but not the same address: a kelvin sign for the K.
        "https://claude.ai/api/mcp/auth_callbac\u{212A}",
        // Somewhere other than this computer, whatever they look like.
        "http://localhost.evil.example/cb", "http://localhost@evil.example/cb", "http://localhost:80@evil.example/",
        "http://user:pw@localhost/cb", "http://@localhost/cb", "http://127.0.0.1:80\\@evil.example/",
        "http://localhost\\.evil.example/", "http://evil.example\\@localhost/cb", "http://localhost%2eevil.example/",
        "http://localhost;evil.example/", "http://localhost,evil.example/", "http://localhostevil/",
        "http://127.0.0.10/", "http://127.0.0.2/cb", "http://0.0.0.0/cb", "http://[::1].evil.example/",
        "http://[::1", "http://[::ffff:127.0.0.1]/", "http:/localhost/cb", "http:localhost/cb", "//localhost/cb",
        "http:///localhost/cb",
        // Odd spellings browsers do take to this computer: stricter than they are, on purpose.
        "http://LOCALHOST/cb", "HTTP://localhost/cb", "http://127.1/cb", "http://0x7f.0.0.1/cb", "http://localhost./cb",
        "http://\u{FF4C}ocalhost/cb",
        // Characters a browser drops or rewrites, or that would end a header or attribute.
        "http://local\thost/cb", "http://localhost/cb\r\nSet-Cookie: a=b", "http://localhost/\u{0}",
        "http://localhost/\"",
        "http://localhost/<b>", "http://localhost/é", " http://localhost/cb", "http://localhost/cb ",
        // Ports, fragments, schemes, sizes.
        "http://localhost:/cb", "http://localhost:0/", "http://localhost:65536/", "http://localhost:-1/",
        "http://localhost:+80/", "http://localhost:8 0/", "http://localhost:\u{0661}/", "http://localhost:80:80/",
        "http://localhost/cb#fragment", "https://localhost/cb", "myapp://callback", "javascript:alert(1)",
        "http://localhost/\(String(repeating: "x", count: 600))", "not a url", "http://", "",
    ])
    func `refuses`(text: String) {
        #expect(rules.allowed(text) == nil)
        #expect(rules.matching(text, registered: [text, Self.claude, "http://localhost/cb"]) == nil)
    }

    @Test(arguments: [
        ("http://localhost:5000/cb", "http://localhost/cb", true),
        ("http://localhost:5000/cb", "http://localhost:3118/cb", true),
        ("http://[::1]:5000/cb?a=1", "http://[::1]/cb?a=1", true),
        ("http://localhost:5000", "http://localhost/", true),
        ("http://localhost:5000/other", "http://localhost/cb", false),
        ("http://localhost:5000/cb?a=1", "http://localhost/cb", false),
        // Other names for this computer may be other apps' (RFC 8252 section 8.3).
        ("http://127.0.0.1:5000/cb", "http://localhost/cb", false),
        // Allowed on this server, but not this client's.
        (claude, "http://localhost/cb", false),
        ("http://localhost/cb", claude, false),
    ])
    func `lets only the port of a loopback URI differ from what's registered`(
        requested: String, registered: String, matches: Bool
    ) {
        #expect((rules.matching(requested, registered: [registered]) != nil) == matches)
    }

    @Test func `adds an answer to the query, replacing what's there`() throws {
        let fields: [URLForm.Field] = [.init("code", "a&b"), .init("iss", "https://mcp.example.com/")]
        let tail = "code=a%26b&iss=https%3A%2F%2Fmcp.example.com%2F"
        for (text, expected) in [
            ("http://localhost:1/cb", "http://localhost:1/cb?\(tail)"),
            ("http://localhost:1/cb?a=%20&iss=evil&code=old", "http://localhost:1/cb?a=+&\(tail)"),
            ("http://localhost:1", "http://localhost:1/?\(tail)"),
            ("https://bare.example.com", "https://bare.example.com/?\(tail)"),
        ] {
            #expect(try #require(rules.allowed(text)).adding(fields) == expected)
        }
    }
}

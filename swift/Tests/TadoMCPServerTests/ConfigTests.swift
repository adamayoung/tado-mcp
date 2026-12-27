import Foundation
import TadoKit
import Testing

@testable import TadoMCPServer

struct ConfigTests {
    static let key = Data(repeating: 7, count: 32).base64EncodedString()
    static let base = [
        "PUBLIC_URL": "https://mcp.example.com", "OAUTH_TOKEN_KEY": key,
        "SIGNIN_PASSPHRASE": "correct horse battery staple",
    ]

    func load(_ changes: [String: String] = [:]) throws -> Config {
        try Config(environment: Self.base.merging(changes) { $1 })
    }

    @Test func `uses container-friendly defaults`() throws {
        let config = try load()
        #expect(config.host == "0.0.0.0")
        #expect(config.port == 3000)
        #expect(config.logLevel == .info)
        #expect(config.allowedHosts.isEmpty && config.allowedUsers.value.isEmpty)
        #expect(config.authFailureLimit == 10 && config.authFailureWindowSeconds == 900)
        #expect(config.callsPerMinute == 60 && config.callsPerHour == 600)
        #expect(config.trustProxy == .loopback)
        #expect(config.tadoClientID == "1bb50063-6b0c-4d11-bd99-387f4a91cc46")
        #expect(config.oauth.publicOrigin == "https://mcp.example.com")
        #expect(config.oauth.tokenKey.value == Data(repeating: 7, count: 32))
        #expect(config.oauth.accessTokenTTLSeconds == 3600)
        #expect(config.oauth.refreshTokenTTLSeconds == 30 * 86_400)
        #expect(config.oauth.redirectURIs == ["https://claude.ai/api/mcp/auth_callback"])
        #expect(config.revision == nil)
    }

    @Test func `parses lists and treats empty values as unset`() throws {
        let config = try load([
            "PORT": "", "ALLOWED_HOSTS": "mcp.example.com, localhost", "GIT_SHA": "abc",
            "ALLOWED_USERS": "Me@Example.com, other@example.com", "TRUST_PROXY": "1",
            "OAUTH_REDIRECT_URIS": "https://app.example.com/cb",
        ])
        #expect(config.port == 3000)
        #expect(config.allowedHosts == ["mcp.example.com", "localhost"])
        #expect(config.allowedUsers.value == ["me@example.com", "other@example.com"])
        #expect(config.trustProxy == .hops(1))
        #expect(config.oauth.redirectURIs.last == "https://app.example.com/cb")
        #expect(config.revision == "abc")
    }

    @Test(arguments: [
        ("PUBLIC_URL", ""), ("PUBLIC_URL", "http://mcp.example.com"), ("PUBLIC_URL", "https://mcp.example.com/mcp"),
        ("PUBLIC_URL", "https://mcp.example.com/?a"), ("PUBLIC_URL", "ftp://mcp.example.com"),
        ("PUBLIC_URL", "nonsense"),
        ("OAUTH_TOKEN_KEY", ""), ("OAUTH_TOKEN_KEY", "AAAAAAAAAAAAAAAAAAAAAA=="), ("OAUTH_TOKEN_KEY", "!!!"),
        ("OAUTH_TOKEN_KEY", "@Microsoft.KeyVault(SecretUri=https://x/)"),
        ("SIGNIN_PASSPHRASE", ""), ("SIGNIN_PASSPHRASE", "short-one"),
        ("SIGNIN_PASSPHRASE", "@Microsoft.KeyVault(SecretUri=https://x/)"),
        ("ALLOWED_USERS", "me"), ("ALLOWED_USERS", "tado:me@example.com"),
        ("PORT", "abc"), ("PORT", "0"), ("LOG_LEVEL", "loud"), ("READ_CALLS_PER_HOUR", "0"),
        ("TRUST_PROXY", "true"), ("TRUST_PROXY", "11"), ("OAUTH_REDIRECT_URIS", "http://app.example.com/cb"),
        ("OAUTH_REDIRECT_URIS", "https://app.example.com/a b"), ("OAUTH_REDIRECT_URIS", "https:///cb"),
        ("OAUTH_ACCESS_TOKEN_TTL_SECONDS", "10"),
    ])
    func `names a bad setting without quoting it`(name: String, value: String) {
        let error = #expect(throws: Config.Invalid.self) { try load([name: value]) }
        #expect(error?.description.contains(name) == true)
        if value.count > 8, !value.hasPrefix("http") { #expect(error?.description.contains(value) == false) }
    }

    @Test func `allows http on localhost only`() throws {
        #expect(try load(["PUBLIC_URL": "http://localhost:3000"]).oauth.publicOrigin == "http://localhost:3000")
        #expect(
            try load(["PUBLIC_URL": "https://MCP.example.com:443/"]).oauth.publicOrigin == "https://mcp.example.com")
    }
}

struct ClientAddressTests {
    @Test(
        arguments: [
            ("10.0.0.1", nil, Config.TrustProxy.hops(1), "10.0.0.1"),
            ("10.0.0.1", "1.2.3.4, 5.6.7.8:1234", .hops(1), "5.6.7.8:1234"),
            ("10.0.0.1", "1.2.3.4, 5.6.7.8", .hops(0), "10.0.0.1"),
            ("10.0.0.1", "1.2.3.4", .hops(5), "1.2.3.4"),
            ("10.0.0.1", "1.2.3.4", .loopback, "10.0.0.1"),
            ("127.0.0.1", "1.2.3.4, 5.6.7.8", .loopback, "5.6.7.8"),
            ("::ffff:127.0.0.1", "1.2.3.4, 127.0.0.1", .loopback, "1.2.3.4"),
            ("::1", nil, .loopback, "::1"),
        ] as [(String, String?, Config.TrustProxy, String)])
    func `believes only trusted proxies`(peer: String, header: String?, trust: Config.TrustProxy, expected: String) {
        #expect(ClientAddress.resolve(peer: peer, forwardedFor: header, trust: trust) == expected)
    }

    @Test(arguments: [
        ("1.2.3.4:5678", "1.2.3.4"), ("1.2.3.4", "1.2.3.4"), ("[2001:db8::1]:443", "2001:db8::1"),
        ("2001:db8::1", "2001:db8::1"), ("unknown", "unknown"),
    ])
    func `drops ports`(address: String, expected: String) {
        #expect(ClientAddress.withoutPort(address) == expected)
    }
}

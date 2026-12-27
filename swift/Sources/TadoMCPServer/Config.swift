public import Foundation
public import TadoKit
import TadoTools

/// Settings from environment variables, named and checked as in the TypeScript server, so either
/// image runs with the same App Service settings.
public struct Config: Sendable {
    public enum LogLevel: String, Sendable, CaseIterable {
        case debug, info, warn, error, silent
    }

    /// Who may set X-Forwarded-For.
    public enum TrustProxy: Sendable, Equatable {
        /// Only a proxy on this machine.
        case loopback
        /// This many hops, e.g. 1 behind App Service's front end.
        case hops(Int)
    }

    /// Used by the bearer check now, and by the sign-in endpoints in phase 2.
    public struct OAuth: Sendable {
        /// Public origin of this server, e.g. `https://mcp.example.com`, without a trailing slash.
        /// Also the OAuth issuer.
        public let publicOrigin: String
        /// 32-byte AES-256-GCM key that seals OAuth tokens.
        public let tokenKey: Secret<Data>
        /// Asked for on the sign-in page before a tado device code is requested.
        public let signInPassphrase: Secret<String>
        public let accessTokenTTLSeconds: Int
        public let refreshTokenTTLSeconds: Int
        /// Exact non-loopback redirect URIs clients may register. Loopback is always ok.
        public let redirectURIs: [String]
    }

    public let host: String
    public let port: Int
    public let logLevel: LogLevel
    /// Host header names accepted on /mcp. Empty disables DNS rebinding protection.
    public let allowedHosts: [String]
    /// Lower-cased tado account emails allowed in. Empty allows any.
    public let allowedUsers: Secret<Set<String>>
    public let authFailureLimit: Int
    public let authFailureWindowSeconds: Int
    public let callsPerMinute: Int
    public let callsPerHour: Int
    public let trustProxy: TrustProxy
    public let oauth: OAuth
    public let tadoClientID: String
    /// The commit the image was built from.
    public let revision: String?

    /// Where Claude's hosted apps send the OAuth response.
    static let claudeRedirectURI = "https://claude.ai/api/mcp/auth_callback"

    /// Names the setting at fault, never its value: two of them are secrets.
    public struct Invalid: Error, Equatable, CustomStringConvertible {
        public let description: String

        init(_ problem: String) {
            description = "Invalid configuration: \(problem)"
        }
    }

    public init(environment: [String: String]) throws {
        let env = Reader(environment)

        host = env.string("HOST") ?? "0.0.0.0"
        port = try env.integer("PORT", default: 3000, in: 1...65_535)
        guard let level = LogLevel(rawValue: env.string("LOG_LEVEL") ?? "info") else {
            throw Invalid("LOG_LEVEL must be one of \(LogLevel.allCases.map(\.rawValue).joined(separator: ", "))")
        }
        logLevel = level
        allowedHosts = env.list("ALLOWED_HOSTS")
        allowedUsers = Secret(Set(try env.list("ALLOWED_USERS").map(Self.allowedUser)))
        authFailureLimit = try env.integer("AUTH_FAILURE_LIMIT", default: 10)
        authFailureWindowSeconds = try env.integer("AUTH_FAILURE_WINDOW_SECONDS", default: 900)
        callsPerMinute = try env.integer("READ_CALLS_PER_MINUTE", default: 60)
        callsPerHour = try env.integer("READ_CALLS_PER_HOUR", default: 600)
        switch env.string("TRUST_PROXY") {
        case nil, "loopback":
            trustProxy = .loopback
        case let hops?:
            guard let count = Int(hops), (0...10).contains(count) else {
                throw Invalid("TRUST_PROXY must be loopback or a number of proxy hops from 0 to 10")
            }
            trustProxy = .hops(count)
        }
        oauth = try Self.oauth(env)
        tadoClientID = env.trimmed("TADO_CLIENT_ID") ?? defaultTadoClientID
        revision = env.string("GIT_SHA")
    }

    private static func oauth(_ env: Reader) throws -> OAuth {
        let key = try env.secret("OAUTH_TOKEN_KEY").trimmingCharacters(in: .whitespacesAndNewlines)
        // Data(base64Encoded:) refuses anything but the standard alphabet with correct padding.
        guard let tokenKey = Data(base64Encoded: key), tokenKey.count == 32 else {
            throw Invalid(
                "OAUTH_TOKEN_KEY must be 32 random bytes, base64 encoded (openssl rand -base64 32)")
        }
        let passphrase = try env.secret("SIGNIN_PASSPHRASE")
        guard passphrase.utf16.count >= 12 else {
            throw Invalid("SIGNIN_PASSPHRASE must be at least 12 characters")
        }
        let extraRedirects = env.list("OAUTH_REDIRECT_URIS")
        for uri in extraRedirects {
            guard let url = URL(string: uri), url.scheme == "https", url.host()?.isEmpty == false else {
                throw Invalid("OAUTH_REDIRECT_URIS must be https URLs")
            }
        }
        return OAuth(
            publicOrigin: try publicOrigin(env),
            tokenKey: Secret(tokenKey),
            signInPassphrase: Secret(passphrase),
            accessTokenTTLSeconds: try env.integer("OAUTH_ACCESS_TOKEN_TTL_SECONDS", default: 3600, in: 60...86_400),
            // tado refresh tokens last up to 30 days, and each refresh starts a new one.
            refreshTokenTTLSeconds: try env.integer(
                "OAUTH_REFRESH_TOKEN_TTL_SECONDS", default: 30 * 86_400, in: 3600...(30 * 86_400)),
            redirectURIs: [claudeRedirectURI] + extraRedirects)
    }

    private static func publicOrigin(_ env: Reader) throws -> String {
        guard let text = env.string("PUBLIC_URL"), let url = URLComponents(string: text),
            let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
            let host = url.host?.lowercased(), !host.isEmpty
        else { throw Invalid("PUBLIC_URL must be this server's URL, e.g. https://mcp.example.com") }
        guard scheme == "https" || ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host) else {
            throw Invalid("PUBLIC_URL must be https (except on localhost)")
        }
        guard ["", "/"].contains(url.path), url.query == nil, url.fragment == nil, url.user == nil else {
            throw Invalid("PUBLIC_URL must be an origin, e.g. https://host")
        }
        // As browsers write an origin: no default port.
        let defaultPort = scheme == "https" ? 443 : 80
        let port = url.port.flatMap { $0 == defaultPort ? nil : ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)"
    }

    /// An ALLOWED_USERS entry is the email address the tado account signs in with.
    private static func allowedUser(_ entry: String) throws -> String {
        let parts = entry.split(separator: "@", omittingEmptySubsequences: false)
        guard parts.count == 2, parts.allSatisfy({ !$0.isEmpty }), !entry.contains(where: \.isWhitespace),
            !parts[0].contains(":")
        else { throw Invalid("ALLOWED_USERS entries must be tado account emails (e.g. user@example.com)") }
        return entry.lowercased()
    }

    /// Reads settings, treating empty values as unset so `PORT=` falls back to the default.
    private struct Reader {
        private let values: [String: String]

        init(_ environment: [String: String]) {
            values = environment.filter { !$0.value.isEmpty }
        }

        func string(_ name: String) -> String? { values[name] }

        func trimmed(_ name: String) -> String? {
            let value = values[name]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return value.isEmpty ? nil : value
        }

        func integer(_ name: String, default fallback: Int, in range: ClosedRange<Int> = 1...Int(Int32.max)) throws
            -> Int
        {
            guard let text = trimmed(name) else { return fallback }
            guard let value = Int(text), range.contains(value) else {
                throw Invalid("\(name) must be a whole number from \(range.lowerBound) to \(range.upperBound)")
            }
            return value
        }

        func list(_ name: String) -> [String] {
            (values[name] ?? "").split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        }

        /// When App Service can't resolve a Key Vault reference, the app gets its literal text.
        /// Refuse to start on it, so that's a failed deploy and not a server with a junk key.
        func secret(_ name: String) throws -> String {
            guard let value = values[name] else { throw Invalid("\(name) is required") }
            if value.hasPrefix("@Microsoft.KeyVault(") {
                throw Invalid(
                    "\(name) is an unresolved Key Vault reference. Check the app's identity has "
                        + "Key Vault Secrets User on the vault")
            }
            return value
        }
    }
}

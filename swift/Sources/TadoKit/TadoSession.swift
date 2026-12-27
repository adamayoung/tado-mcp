import Crypto
import Foundation

/// A tado X home the signed-in account can see, as recorded at sign-in.
public struct Home: Sendable, Equatable {
    public let id: Int
    public let name: String
    /// IANA time zone, e.g. Europe/London.
    public let timeZone: String

    public init(id: Int, name: String, timeZone: String) {
        self.id = id
        self.name = name
        self.timeZone = timeZone
    }
}

/// Who is calling, for one request: the tado account's email, its tado access token and its homes,
/// all opened from our sealed access token. Never persisted.
public struct TadoSession: Sendable {
    /// The tado account email, lower-cased. Personal data: don't log it.
    public let email: Secret<String>
    /// The tado access token. Hand it only to tado.
    public let accessToken: Secret<String>
    public let homes: [Home]
    /// Opaque, stable key for per-account limits and quota tracking.
    public let accountKey: String

    public init(email: String, accessToken: String, homes: [Home]) {
        let email = Self.normalized(email)
        self.email = Secret(email)
        self.accessToken = Secret(accessToken)
        self.homes = homes
        self.accountKey = Self.accountKey(email: email)
    }

    public static func accountKey(email: String) -> String {
        let digest = SHA256.hash(data: Data("tado-mcp/account/\(normalized(email))".utf8))
        return String(Data(digest).base64URLEncodedString().prefix(22))
    }

    private static func normalized(_ email: String) -> String {
        email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}

extension TadoSession: CustomStringConvertible, CustomReflectable {
    public var description: String { "TadoSession([REDACTED])" }
    public var customMirror: Mirror { Mirror(self, children: []) }
}

import TadoKit

// What sealed tokens hold. Field names, types and which are optional match the TypeScript server's, so
// either server opens the other's. Times are whole seconds since the epoch.

/// A registered client. Its id is this, sealed: nothing about clients is stored.
struct ClientPayload: Codable, Sendable {
    /// Redirect URIs.
    var r: [String]
    /// Name.
    var n: String?
    /// When it registered.
    var iat: Int
}

/// An authorization request waiting for the passphrase.
struct RequestPayload: Codable, Sendable, Redacted {
    /// Fingerprint of the client id.
    var cid: String
    /// Redirect URI.
    var r: String
    /// PKCE challenge.
    var cc: String
    /// The client's state.
    var st: String?
    /// Client name.
    var n: String?
    var exp: Int
}

/// A sign-in started in tado: the authorization request plus tado's device code.
struct DevicePayload: Codable, Sendable, Redacted {
    var cid: String
    var r: String
    var cc: String
    var st: String?
    var n: String?
    var exp: Int
    /// tado's device code.
    var dc: String
    /// The code the user checks.
    var uc: String
    /// Where they approve it.
    var url: String
    /// Seconds between checks.
    var iv: Int
}

/// An authorization code.
struct CodePayload: Codable, Sendable, Redacted {
    var cid: String
    var r: String
    var cc: String
    /// Shared by every code issued for one sign-in: one exchange uses them all up.
    var jti: String
    var exp: Int
    /// tado account email.
    var sub: String
    /// tado access token, and when it expires.
    var at: String
    var atx: Int
    /// tado refresh token.
    var rt: String
    /// tado X homes, recorded at sign-in.
    var h: [AccessPayload.Home]

    var isComplete: Bool { !sub.isEmpty && !at.isEmpty && !rt.isEmpty && h.allSatisfy { $0.i > 0 } }
}

struct RefreshPayload: Codable, Sendable, Redacted {
    var cid: String
    var n: String?
    var exp: Int
    var sub: String
    var rt: String
    var h: [AccessPayload.Home]

    var isComplete: Bool { !sub.isEmpty && !rt.isEmpty && h.allSatisfy { $0.i > 0 } }
}

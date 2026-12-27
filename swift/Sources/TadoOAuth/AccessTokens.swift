public import TadoKit

/// Who made a request: the tado session its access token carries, and the client it was issued to.
public struct Caller: Sendable {
    public let session: TadoSession
    /// Short fingerprint of the sealed client id (never the id itself, which is long).
    public let clientID: String
    /// The name the client registered with, e.g. "Claude".
    public let clientName: String?

    public init(session: TadoSession, clientID: String, clientName: String?) {
        self.session = session
        self.clientID = clientID
        self.clientName = clientName
    }
}

/// What an access token holds. Short keys keep the tokens small; they match the TypeScript server's,
/// so either server opens the other's tokens.
public struct AccessPayload: Codable, Sendable, Redacted {
    public struct Home: Codable, Sendable, Redacted {
        public var i: Int
        public var n: String
        public var tz: String

        public init(_ home: TadoKit.Home) {
            i = home.id
            n = home.name
            tz = home.timeZone
        }
    }

    /// Fingerprint of the client id.
    public var cid: String
    /// Client name.
    public var n: String?
    /// Expiry, in seconds since the epoch.
    public var exp: Double
    /// tado account email.
    public var sub: String
    /// tado access token.
    public var at: String
    /// tado X homes, recorded at sign-in.
    public var h: [Home]

    public init(clientID: String, clientName: String?, expiresAt: Double, session: TadoSession) {
        cid = clientID
        n = clientName
        exp = expiresAt
        sub = session.email.value
        at = session.accessToken.value
        h = session.homes.map(Home.init)
    }

    init(cid: String, n: String?, exp: Double, sub: String, at: String, h: [Home]) {
        self.cid = cid
        self.n = n
        self.exp = exp
        self.sub = sub
        self.at = at
        self.h = h
    }
}

/// Opens the bearer tokens `/mcp` accepts. `AuthorizationServer` issues them.
public struct AccessTokens: Sendable {
    private let sealer: TokenSealer
    private let now: Clock

    public init(sealer: TokenSealer, now: @escaping Clock = systemClock) {
        self.sealer = sealer
        self.now = now
    }

    /// The caller a valid, unexpired access token was issued to, or nil.
    public func caller(for token: String) -> Caller? {
        guard let payload = sealer.open(.access, token, as: AccessPayload.self),
            payload.exp > Double(now() / 1000), !payload.sub.isEmpty, !payload.at.isEmpty,
            payload.h.allSatisfy({ $0.i > 0 })
        else { return nil }
        let homes = payload.h.map { Home(id: $0.i, name: $0.n, timeZone: $0.tz) }
        return Caller(
            session: TadoSession(email: payload.sub, accessToken: payload.at, homes: homes),
            clientID: payload.cid, clientName: payload.n)
    }
}

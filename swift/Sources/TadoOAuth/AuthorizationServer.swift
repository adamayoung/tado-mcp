import Foundation
public import Logging
public import TadoKit

/// A registered client, opened from its own id.
public struct RegisteredClient: Sendable {
    /// Long, and good for starting a sign-in: use `fingerprint` in logs.
    public let id: String
    public let issuedAt: Int
    public let name: String?
    public let redirectURIs: [String]

    var fingerprint: String { TadoOAuth.fingerprint(id) }
}

/// An authorization request waiting for the passphrase.
public struct PendingRequest: Sendable {
    let payload: RequestPayload
    public let redirect: RedirectURI

    public var clientName: String? { payload.n }
}

/// A sign-in started in tado, waiting to be approved.
public struct DeviceSignIn: Sendable {
    let payload: DevicePayload
    public let redirect: RedirectURI

    public var clientName: String? { payload.n }
    public var userCode: String { payload.uc }
    public var verificationURL: String { payload.url }
    public var intervalSeconds: Int { payload.iv }
}

/// A completed tado sign-in, ready to become an authorization code.
struct SignedIn: Sendable {
    let id: String
    let session: TadoSession
    let tokens: TadoTokens
    /// When tado issued the tokens.
    let issuedAt: Milliseconds
}

public struct IssuedTokens: Sendable, Redacted {
    public let accessToken: String
    public let refreshToken: String
    public let expiresIn: Int
}

/// A stateless OAuth 2.1 authorization server, apart from its HTTP routes.
///
/// Nothing is stored. A registered client's id is its own sealed metadata; authorization codes and
/// tokens are sealed envelopes. Our access token carries tado's access token, and expires just before
/// it; our refresh token carries tado's refresh token. tado rotates refresh tokens (each refresh
/// revokes the old one), so every refresh here does exactly one tado refresh and hands the client the
/// new pair: tado's rotation is mirrored to the client one for one.
public struct AuthorizationServer: Sendable {
    public struct Settings: Sendable {
        /// This server's origin. The issuer, and with `/mcp` the one resource tokens are for.
        public let origin: String
        /// Redirect URIs allowed besides loopback.
        public let redirectURIs: [String]
        public let accessTokenSeconds: Int
        public let refreshTokenSeconds: Int
        /// The ALLOWED_USERS check, by tado account email.
        public let isAllowed: @Sendable (_ email: String) -> Bool

        public init(
            origin: String, redirectURIs: [String], accessTokenSeconds: Int, refreshTokenSeconds: Int,
            isAllowed: @escaping @Sendable (_ email: String) -> Bool
        ) {
            self.origin = origin
            self.redirectURIs = redirectURIs
            self.accessTokenSeconds = accessTokenSeconds
            self.refreshTokenSeconds = refreshTokenSeconds
            self.isAllowed = isAllowed
        }
    }

    private static let maxRedirectURIs = 5
    private static let maxNameLength = 100
    private static let maxStateLength = 1024
    private static let requestSeconds = 15 * 60
    private static let codeSeconds = 60
    /// Our access tokens end this long before tado's, so clients refresh before tado says no.
    private static let accessMarginSeconds = 60
    private static let minAccessSeconds = 30
    /// How long a repeated refresh, or a browser that lost the answer to an approved sign-in, is given
    /// the same answer.
    static let replayFor: Milliseconds = 5 * 60 * 1000

    let settings: Settings
    private let sealer: TokenSealer
    private let rules: RedirectRules
    private let signIn: TadoSignIn
    private let logger: Logger
    private let now: Clock
    private let usedCodes: UsedCodes
    /// Refreshes in flight or just finished, by a hash of the refresh token presented. Clients do race
    /// refreshes (two conversations, a retried request); without this the second would send tado a
    /// token the first already spent, and the sign-in would end.
    private let refreshes: SharedWork<Result<IssuedTokens, OAuthError>>

    public init(
        settings: Settings, sealer: TokenSealer, signIn: TadoSignIn, logger: Logger, now: @escaping Clock = systemClock
    ) {
        self.settings = settings
        self.sealer = sealer
        self.rules = RedirectRules(configured: settings.redirectURIs)
        self.signIn = signIn
        self.logger = logger
        self.now = now
        usedCodes = UsedCodes(now: now)
        // A failure isn't worth repeating: let the next attempt ask tado again.
        refreshes = SharedWork(keepFor: Self.replayFor, now: now) { (try? $0.get()) != nil }
    }

    public var issuer: String { "\(settings.origin)/" }
    public var resource: String { "\(settings.origin)/mcp" }

    // MARK: Clients

    /// Every client is public: PKCE protects the code, and a secret derived from a stateless id would
    /// protect nothing.
    public func register(redirectURIs: [String], name: String?) throws(OAuthError) -> RegisteredClient {
        guard (1...Self.maxRedirectURIs).contains(redirectURIs.count) else {
            throw OAuthError(.invalidClientMetadata, "Register 1 to \(Self.maxRedirectURIs) redirect_uris")
        }
        for uri in redirectURIs where rules.allowed(uri) == nil {
            throw OAuthError(.invalidClientMetadata, "redirect_uri not allowed: \(uri.shortened(to: 200))")
        }
        let payload = ClientPayload(r: redirectURIs, n: name?.shortened(to: Self.maxNameLength), iat: seconds)
        return Self.client(id: try seal(.client, payload), payload)
    }

    /// The client behind an id we sealed, or nil. One whose redirect URI has since been removed from the
    /// settings can't be used any more.
    public func client(id: String) -> RegisteredClient? {
        guard let payload = sealer.open(.client, id, as: ClientPayload.self), !payload.r.isEmpty,
            payload.r.allSatisfy({ rules.allowed($0) != nil })
        else { return nil }
        return Self.client(id: id, payload)
    }

    private static func client(id: String, _ payload: ClientPayload) -> RegisteredClient {
        RegisteredClient(id: id, issuedAt: payload.iat, name: payload.n, redirectURIs: payload.r)
    }

    // MARK: Authorization requests

    /// Where to answer an authorization request. Until this has answered, errors must be shown and not
    /// redirected: the address could be anyone's.
    public func redirect(for client: RegisteredClient, requested: String?) throws(OAuthError) -> RedirectURI {
        let registered = client.redirectURIs
        guard let requested = requested ?? (registered.count == 1 ? registered.first : nil) else {
            throw OAuthError(.invalidRequest, "redirect_uri must be specified: several are registered")
        }
        guard let redirect = rules.matching(requested, registered: registered) else {
            throw OAuthError(.invalidRequest, "Unregistered redirect_uri")
        }
        return redirect
    }

    /// Checks a request and seals it, to travel in the sign-in page.
    public func authorize(
        _ client: RegisteredClient, redirect: RedirectURI, challenge: String, state: String?, resource: String?
    ) throws(OAuthError) -> (sealed: String, request: PendingRequest) {
        try checkResource(resource)
        guard (43...128).contains(challenge.utf8.count) else {
            throw OAuthError(.invalidRequest, "code_challenge must be an S256 challenge")
        }
        let payload = RequestPayload(
            cid: client.fingerprint, r: redirect.text, cc: challenge, st: state?.shortened(to: Self.maxStateLength),
            n: client.name, exp: seconds + Self.requestSeconds)
        return (try seal(.request, payload), PendingRequest(payload: payload, redirect: redirect))
    }

    /// The request behind a sign-in form, or nil if it's forged or expired.
    public func openRequest(_ sealed: String) -> PendingRequest? {
        guard let payload = sealer.open(.request, sealed, as: RequestPayload.self), payload.exp > seconds,
            let redirect = rules.allowed(payload.r)
        else { return nil }
        return PendingRequest(payload: payload, redirect: redirect)
    }

    /// Seals a sign-in started in tado. It lives as long as tado's device code.
    func seal(_ request: PendingRequest, _ device: DeviceAuthorization) throws(OAuthError) -> StartedSignIn {
        let asked = request.payload
        let payload = DevicePayload(
            cid: asked.cid, r: asked.r, cc: asked.cc, st: asked.st, n: asked.n,
            exp: min(asked.exp, seconds + device.expiresInSeconds), dc: device.deviceCode.value,
            uc: device.userCode.value, url: device.verificationURL.value, iv: device.intervalSeconds)
        return StartedSignIn(
            sealed: try seal(.device, payload), device: DeviceSignIn(payload: payload, redirect: request.redirect))
    }

    /// A started sign-in, or nil if it's forged. It may have expired.
    public func openDevice(_ sealed: String) -> DeviceSignIn? {
        guard let payload = sealer.open(.device, sealed, as: DevicePayload.self),
            let redirect = rules.allowed(payload.r)
        else { return nil }
        return DeviceSignIn(payload: payload, redirect: redirect)
    }

    // MARK: Codes

    /// Where to send the browser after a completed sign-in: back to the client with a fresh code. May be
    /// called again for the same sign-in, for up to `replayFor`.
    func redirectWithCode(_ device: DeviceSignIn, _ signedIn: SignedIn) throws(OAuthError) -> String {
        let code = try seal(
            .code,
            CodePayload(
                cid: device.payload.cid, r: device.payload.r, cc: device.payload.cc, jti: signedIn.id,
                exp: seconds + Self.codeSeconds, sub: signedIn.session.email.value,
                at: signedIn.tokens.accessToken.value,
                atx: Int(signedIn.issuedAt / 1000) + signedIn.tokens.expiresInSeconds,
                rt: signedIn.tokens.refreshToken.value, h: signedIn.session.homes.map(AccessPayload.Home.init)))
        return answer(to: device.redirect, state: device.payload.st, [.init("code", code)])
    }

    /// Where to send the browser when a request with a good redirect URI fails.
    public func redirect(_ error: OAuthError, to redirect: RedirectURI, state: String?) -> String {
        answer(
            to: redirect, state: state,
            [.init("error", error.code.rawValue), .init("error_description", error.description)])
    }

    /// Every authorization response says who it's from (RFC 9207), so a client signing in to several
    /// servers can't be fooled into sending one's code to another.
    private func answer(to redirect: RedirectURI, state: String?, _ fields: [URLForm.Field]) -> String {
        redirect.adding(fields + (state.map { [.init("state", $0)] } ?? []) + [.init("iss", issuer)])
    }

    public func exchange(
        code sealed: String, verifier: String, redirectURI: String?, resource: String?, client: RegisteredClient
    ) throws(OAuthError) -> IssuedTokens {
        guard let code = sealer.open(.code, sealed, as: CodePayload.self), code.isComplete else {
            throw OAuthError(.invalidGrant, "Invalid authorization code")
        }
        guard code.exp > seconds else { throw OAuthError(.invalidGrant, "Authorization code has expired") }
        guard code.cid == client.fingerprint else {
            throw OAuthError(.invalidGrant, "Authorization code was issued to another client")
        }
        guard digest(verifier) == code.cc else {
            throw OAuthError(.invalidGrant, "code_verifier does not match the challenge")
        }
        guard redirectURI == nil || redirectURI == code.r else {
            throw OAuthError(.invalidGrant, "redirect_uri does not match the authorization request")
        }
        try checkResource(resource)
        // Remembered for longer than this code lasts: a later code for the same sign-in shares its id.
        guard usedCodes.consume(code.jti, until: now() + Self.replayFor + Milliseconds(Self.codeSeconds) * 1000) else {
            throw OAuthError(.invalidGrant, "Authorization code has already been used")
        }
        return try issue(
            clientID: code.cid, clientName: client.name, email: code.sub, homes: code.h, accessToken: code.at,
            accessExpiresAt: code.atx, refreshToken: code.rt)
    }

    // MARK: Refreshing

    public func refresh(
        _ sealed: String, resource: String?, client: RegisteredClient
    ) async throws(OAuthError) -> IssuedTokens {
        guard let token = sealer.open(.refresh, sealed, as: RefreshPayload.self), token.isComplete else {
            throw OAuthError(.invalidGrant, "Invalid refresh token")
        }
        guard token.exp > seconds else { throw OAuthError(.invalidGrant, "Refresh token has expired") }
        guard token.cid == client.fingerprint else {
            throw OAuthError(.invalidGrant, "Refresh token was issued to another client")
        }
        try checkResource(resource)
        // Removing the account from ALLOWED_USERS ends its sign-in at the next refresh.
        guard settings.isAllowed(token.sub) else {
            auditAuth(logger, .notAllowed, client: token.cid)
            throw OAuthError(.invalidGrant, "This account is not allowed on this server")
        }

        let name = client.name
        let (result, isRepeat) = await refreshes.result(for: digest(sealed)) {
            await self.refreshInTado(token, clientName: name)
        }
        if isRepeat {
            logger.info("oauth refresh repeated; reusing the result", metadata: ["client": .string(token.cid)])
        }
        return try result.get()
    }

    private func refreshInTado(_ token: RefreshPayload, clientName: String?) async -> Result<IssuedTokens, OAuthError> {
        let tokens: TadoTokens
        do {
            tokens = try await signIn.refresh(Secret(token.rt))
        } catch .auth {
            auditAuth(logger, .refreshFailed, client: token.cid)
            return .failure(
                OAuthError(
                    .invalidGrant,
                    "tado ended this sign-in. Reconnect this server and approve the sign-in in tado again."))
        } catch {
            logger.error("oauth refresh could not reach tado", metadata: ["error": "\(error)"])
            return .failure(OAuthError(.serverError, "Could not reach tado to refresh the sign-in. Try again."))
        }
        auditAuth(logger, .refresh, client: token.cid)
        return Result { () throws(OAuthError) in
            try issue(
                clientID: token.cid, clientName: clientName, email: token.sub, homes: token.h,
                accessToken: tokens.accessToken.value, accessExpiresAt: seconds + tokens.expiresInSeconds,
                refreshToken: tokens.refreshToken.value)
        }
    }

    private func issue(
        clientID: String, clientName: String?, email: String, homes: [AccessPayload.Home], accessToken: String,
        accessExpiresAt: Int, refreshToken: String
    ) throws(OAuthError) -> IssuedTokens {
        let now = seconds
        let expiresAt = max(
            now + Self.minAccessSeconds,
            min(now + settings.accessTokenSeconds, accessExpiresAt - Self.accessMarginSeconds))
        let name = clientName?.shortened(to: Self.maxNameLength)
        return IssuedTokens(
            accessToken: try seal(
                .access,
                AccessPayload(cid: clientID, n: name, exp: Double(expiresAt), sub: email, at: accessToken, h: homes)),
            // tado's refresh token lasts 30 days from when it was issued, so ours does too.
            refreshToken: try seal(
                .refresh,
                RefreshPayload(
                    cid: clientID, n: name, exp: now + settings.refreshTokenSeconds, sub: email, rt: refreshToken,
                    h: homes)),
            expiresIn: expiresAt - now)
    }

    // MARK: Checks

    /// RFC 8707 resource indicator. We protect one resource, so accept its URL or the bare origin (some
    /// clients send that), with or without a trailing slash.
    private func checkResource(_ resource: String?) throws(OAuthError) {
        guard let resource else { return }
        guard let url = URLComponents(string: resource), url.scheme != nil else {
            throw OAuthError(.invalidRequest, "resource must be a URL")
        }
        guard webOrigin(url) == settings.origin, ["", "/", "/mcp", "/mcp/"].contains(url.percentEncodedPath),
            (url.query ?? "").isEmpty, (url.fragment ?? "").isEmpty, url.user == nil, url.password == nil
        else { throw OAuthError(.invalidTarget, "This server only issues tokens for \(self.resource)") }
    }

    private func seal(_ kind: TokenKind, _ payload: some Encodable) throws(OAuthError) -> String {
        do {
            return try sealer.seal(kind, payload)
        } catch {
            throw OAuthError(.serverError, "Internal Server Error")
        }
    }

    private var seconds: Int { Int(now() / 1000) }
}

/// A sign-in just started in tado, and its sealed form for the page to post back.
public struct StartedSignIn: Sendable, Redacted {
    public let sealed: String
    public let device: DeviceSignIn
}

extension String {
    /// Its first Unicode characters. By scalar, because one `Character` can be any number of bytes.
    fileprivate func shortened(to length: Int) -> String {
        String(String.UnicodeScalarView(unicodeScalars.prefix(length)))
    }
}

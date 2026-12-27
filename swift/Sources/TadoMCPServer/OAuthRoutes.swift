import Crypto
import Foundation
import HTTPTypes
import Hummingbird
import Logging
import NIOCore
import NIOFoundationCompat
import TadoKit
import TadoOAuth

/// The sign-in endpoints: OAuth metadata, `/register`, `/authorize`, `/token`, and the pages behind
/// `/login`. What they mean is decided in `TadoOAuth`; this reads requests and writes answers.
struct OAuthRoutes: Sendable {
    private typealias Method = HTTPRequest.Method
    private typealias Handler = @Sendable (Request, ServerRequestContext) async throws -> Response

    private static let maxLoginBytes = 16 * 1024
    private static let maxTokenBytes = 64 * 1024
    private static let maxRegistrationBytes = 100 * 1024
    private static let resourceName = "tado smart heating"

    private let server: AuthorizationServer
    private let signIns: DeviceSignIns
    private let config: Config
    private let logger: Logger
    /// SHA-256 of the sign-in passphrase. Comparing digests takes the same time wherever they differ.
    private let passphrase: Secret<SHA256Digest>
    /// Wrong passphrases and accounts that aren't allowed, per address.
    private let failures: AttemptLimiter
    private let authorizeLimit: AttemptLimiter
    private let tokenLimit: AttemptLimiter
    private let registerLimit: AttemptLimiter

    init(config: Config, sealer: TokenSealer, quota: QuotaTracker, dependencies: AppDependencies) {
        let (transport, logger, clock) = (dependencies.transport, dependencies.logger, dependencies.clock)
        let tado = TadoSignIn(transport: transport, clientID: config.tadoClientID, logger: logger)
        func limit(_ count: Int) -> AttemptLimiter { AttemptLimiter(limit: count, seconds: 15 * 60, now: clock) }
        failures = AttemptLimiter(limit: config.authFailureLimit, seconds: config.authFailureWindowSeconds, now: clock)
        authorizeLimit = limit(100)
        tokenLimit = limit(100)
        registerLimit = limit(30)
        server = AuthorizationServer(
            settings: .init(
                origin: config.oauth.publicOrigin, redirectURIs: config.oauth.redirectURIs,
                accessTokenSeconds: config.oauth.accessTokenTTLSeconds,
                refreshTokenSeconds: config.oauth.refreshTokenTTLSeconds, isAllowed: config.allows(email:)),
            sealer: sealer, signIn: tado, logger: logger, now: clock)
        signIns = DeviceSignIns(
            server: server, signIn: tado, transport: transport, quota: quota, limiter: failures, logger: logger,
            now: clock)
        passphrase = Secret(SHA256.hash(data: Data(config.oauth.signInPassphrase.value.utf8)))
        self.config = config
        self.logger = logger
    }

    func add(to router: Router<ServerRequestContext>) {
        let metadata = authorizationServerMetadata
        let resource = protectedResourceMetadata
        add("/.well-known/oauth-authorization-server", [.get, .head], crossOrigin: true, to: router) { _, _ in
            .json(.ok, metadata)
        }
        // Clients that ignore the WWW-Authenticate pointer look at the root path too.
        for path in ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"] {
            add(RouterPath(path), [.get, .head], crossOrigin: true, to: router) { _, _ in .json(.ok, resource) }
        }
        add("/register", [.post], crossOrigin: true, to: router, register)
        add("/token", [.post], crossOrigin: true, to: router, token)
        add("/authorize", [.get, .post], to: router, authorize)
        router.post("/login", use: login)
        router.post("/login/poll", use: poll)
        router.post("/login/complete", use: complete)
    }

    // MARK: Metadata

    /// RFC 8414, plus RFC 9207's promise that every authorization response says who it's from.
    private var authorizationServerMetadata: JSON {
        let origin = config.oauth.publicOrigin
        return [
            "issuer": .string(server.issuer),
            "authorization_endpoint": .string("\(origin)/authorize"),
            "response_types_supported": ["code"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint": .string("\(origin)/token"),
            "token_endpoint_auth_methods_supported": ["client_secret_post", "none"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "registration_endpoint": .string("\(origin)/register"),
            "authorization_response_iss_parameter_supported": true,
        ]
    }

    /// RFC 9728.
    private var protectedResourceMetadata: JSON {
        [
            "resource": .string(server.resource), "authorization_servers": [.string(server.issuer)],
            "resource_name": .string(Self.resourceName),
        ]
    }

    // MARK: Registration (RFC 7591)

    private func register(_ request: Request, _ context: ServerRequestContext) async throws -> Response {
        struct Metadata: Decodable {
            let redirect_uris: [String]
            let client_name: String?
        }
        if let refusal = overLimit(registerLimit, request, context) { return refusal }
        guard let body = try await Self.body(request, Self.maxRegistrationBytes) else { return Self.tooLarge }
        return await answer { () async throws(OAuthError) in
            guard let metadata = try? JSONDecoder().decode(Metadata.self, from: Data(buffer: body)) else {
                throw OAuthError(.invalidClientMetadata, "Send client metadata as JSON, with redirect_uris")
            }
            let client = try server.register(redirectURIs: metadata.redirect_uris, name: metadata.client_name)
            var fields: [JSON.Member] = [
                .init("client_id", .string(client.id)), .init("client_id_issued_at", .int(client.issuedAt)),
            ]
            if let name = client.name { fields.append(.init("client_name", .string(name))) }
            fields += [
                .init("redirect_uris", .array(client.redirectURIs.map(JSON.string))),
                .init("token_endpoint_auth_method", "none"),
                .init("grant_types", ["authorization_code", "refresh_token"]),
                .init("response_types", ["code"]),
            ]
            return .json(.created, .object(fields))
        }
    }

    // MARK: Authorization

    private func authorize(_ request: Request, _ context: ServerRequestContext) async throws -> Response {
        if let refusal = overLimit(authorizeLimit, request, context) { return refusal }
        let form: URLForm
        if request.method == .post {
            guard let posted = try await Self.form(request, Self.maxTokenBytes) else { return Self.tooLarge }
            form = posted
        } else {
            form = URLForm(encoded: request.uri.query ?? "")
        }
        return await answer { () async throws(OAuthError) in
            // Errors in these two are shown here: until the redirect URI is known to be the client's own,
            // redirecting could send the browser anywhere.
            let client = try self.client(try form.required("client_id"))
            let redirect = try server.redirect(for: client, requested: try form.optional("redirect_uri"))
            // Nothing may stop an error from being reported, so a repeated state is only left out here.
            let state = try? form.optional("state")
            do throws(OAuthError) {
                guard try form.required("response_type") == "code" else {
                    throw OAuthError(.invalidRequest, "response_type must be code")
                }
                guard try form.required("code_challenge_method") == "S256" else {
                    throw OAuthError(.invalidRequest, "code_challenge_method must be S256")
                }
                let (sealed, pending) = try server.authorize(
                    client, redirect: redirect, challenge: try form.required("code_challenge"),
                    state: try form.optional("state"), resource: try form.optional("resource"))
                return .page(.ok, .passphrase(sealed: sealed, request: pending))
            } catch {
                return .redirect(.found, server.redirect(error, to: redirect, state: state))
            }
        }
    }

    // MARK: Tokens

    private func token(_ request: Request, _ context: ServerRequestContext) async throws -> Response {
        if let refusal = overLimit(tokenLimit, request, context) { return refusal }
        guard let form = try await Self.form(request, Self.maxTokenBytes) else { return Self.tooLarge }
        return await answer { () async throws(OAuthError) in
            // Clients are public, so there's no secret to check, but some send their id as a Basic user name.
            let basicID = Self.basicUser(request.headers[.authorization])
            guard let clientID = try form.optional("client_id") ?? basicID else {
                throw OAuthError(.invalidRequest, "client_id is required")
            }
            let client = try self.client(clientID)
            let resource = try form.optional("resource")
            let tokens: IssuedTokens
            switch try form.required("grant_type") {
            case "authorization_code":
                tokens = try server.exchange(
                    code: try form.required("code"), verifier: try form.required("code_verifier"),
                    redirectURI: try form.optional("redirect_uri"), resource: resource, client: client)
            case "refresh_token":
                tokens = try await server.refresh(
                    try form.required("refresh_token"), resource: resource, client: client)
            default:
                throw OAuthError(.unsupportedGrantType, "The grant type is not supported by this server")
            }
            return .json(
                .ok,
                [
                    "access_token": .string(tokens.accessToken), "token_type": "Bearer",
                    "expires_in": .int(tokens.expiresIn), "refresh_token": .string(tokens.refreshToken),
                ])
        }
    }

    private func client(_ id: String) throws(OAuthError) -> RegisteredClient {
        guard let client = server.client(id: id) else { throw OAuthError(.invalidClient, "Invalid client_id") }
        return client
    }

    /// The user name in a Basic header, percent-decoded as RFC 6749 section 2.3.1 has it.
    static func basicUser(_ header: String?) -> String? {
        let parts = (header ?? "").split(whereSeparator: { $0 == " " || $0 == "\t" })
        guard parts.count == 2, parts[0].lowercased() == "basic", let data = Data(base64Encoded: String(parts[1])),
            let text = String(data: data, encoding: .utf8), let colon = text.firstIndex(of: ":"),
            let user = text[..<colon].removingPercentEncoding, !user.isEmpty
        else { return nil }
        return user
    }

    // MARK: Signing in

    /// The passphrase form: checks it, then starts tado's device-code sign-in.
    private func login(_ request: Request, _ context: ServerRequestContext) async throws -> Response {
        guard let form = try await Self.form(request, Self.maxLoginBytes) else { return Self.tooLarge }
        let ip = address(request, context)
        // Before anything else, so a blocked address learns nothing about the form it sent.
        if let wait = failures.retryAfter(ip) { return blocked(ip, wait) }
        guard let sealed = try? form.optional("request"), let pending = server.openRequest(sealed) else {
            return Self.expiredLink
        }
        let given = SHA256.hash(data: Data(((try? form.optional("passphrase")) ?? "").utf8))
        switch failures.attempt(ip, { given == passphrase.value }) {
        case .blocked(let wait): return blocked(ip, wait)
        case .failed:
            auditAuth(logger, .loginFailed, ip: ip, step: "passphrase")
            return .page(
                .unauthorized,
                .passphrase(sealed: sealed, request: pending, error: "That passphrase isn't right."))
        case .passed: break
        }
        do {
            let started = try await signIns.start(pending, ip: ip)
            return .page(
                .ok,
                .approve(
                    sealed: started.sealed, device: started.device, interval: started.device.intervalSeconds))
        } catch {
            return .page(error)
        }
    }

    /// The approve page's background check.
    private func poll(_ request: Request, _ context: ServerRequestContext) async throws -> Response {
        guard let form = try await Self.form(request, Self.maxLoginBytes) else { return Self.tooLarge }
        func answer(_ status: HTTPResponse.Status, _ body: JSON) -> Response {
            .json(status, body, headers: [.cacheControl: "no-store"])
        }
        guard let sealed = try? form.optional("device"), let device = server.openDevice(sealed) else {
            return answer(.badRequest, ["status": "failed", "message": "Sign-in link expired. Start again."])
        }
        switch await signIns.check(device, ip: address(request, context)) {
        case .pending(let interval): return answer(.ok, ["status": "pending", "interval": .int(interval)])
        case .done(let redirect): return answer(.ok, ["status": "done", "redirect": .string(redirect.value)])
        case .failed(let failure):
            return answer(.init(code: failure.status), ["status": "failed", "message": .string(failure.message)])
        }
    }

    /// The "I've approved it" button, for browsers without the script.
    private func complete(_ request: Request, _ context: ServerRequestContext) async throws -> Response {
        guard let form = try await Self.form(request, Self.maxLoginBytes) else { return Self.tooLarge }
        guard let sealed = try? form.optional("device"), let device = server.openDevice(sealed) else {
            return Self.expiredLink
        }
        switch await signIns.check(device, ip: address(request, context)) {
        case .pending(let interval):
            return .page(
                .ok,
                .approve(
                    sealed: sealed, device: device, interval: interval,
                    error: "tado hasn't confirmed it yet. Approve it in tado, then try again."))
        case .done(let redirect): return .redirect(.seeOther, redirect.value)
        case .failed(let failure): return .page(failure)
        }
    }

    private static var expiredLink: Response {
        .page(
            .badRequest,
            .message(
                title: "Sign-in link expired", "Go back to the app you were connecting and start again."))
    }

    private func blocked(_ ip: String, _ wait: Milliseconds) -> Response {
        auditAuth(logger, .loginRateLimited, ip: ip)
        var response = Response.page(
            .tooManyRequests, .message(title: "Too many attempts", "Wait a few minutes, then try again."))
        response.headers[.retryAfter] = Self.wholeSeconds(wait)
        return response
    }

    // MARK: Plumbing

    /// Adds a route for `methods`, and answers for the rest. With `crossOrigin`, web pages on any origin
    /// may call it (CORS): clients that run in a browser need to, and it takes no cookies.
    private func add(
        _ path: RouterPath, _ methods: [Method], crossOrigin: Bool = false, to router: Router<ServerRequestContext>,
        _ handler: @escaping Handler
    ) {
        for method in [Method.get, .head, .post, .put, .patch, .delete, .options] {
            router.on(path, method: method) { request, context in
                var response: Response
                if methods.contains(method) {
                    response = try await handler(request, context)
                } else if crossOrigin, method == .options {
                    response = Response(status: .noContent, headers: Self.preflight(request, methods))
                } else {
                    let error = OAuthError(.methodNotAllowed, "The method \(method.rawValue) is not allowed here")
                    response = Self.error(error)
                    response.headers[.allow] = Self.list(methods)
                }
                if crossOrigin { response.headers[.accessControlAllowOrigin] = "*" }
                return response
            }
        }
    }

    private static func preflight(_ request: Request, _ methods: [Method]) -> HTTPFields {
        var headers: HTTPFields = [
            .accessControlAllowMethods: list(methods), .vary: "Access-Control-Request-Headers",
        ]
        headers[.accessControlAllowHeaders] = request.headers[.accessControlRequestHeaders]
        return headers
    }

    private static func list(_ methods: [Method]) -> String {
        methods.map(\.rawValue).joined(separator: ", ")
    }

    /// Runs an endpoint that reports its problems as OAuth errors.
    private func answer(_ body: () async throws(OAuthError) -> Response) async -> Response {
        var response: Response
        do {
            response = try await body()
        } catch {
            response = Self.error(error)
        }
        response.headers[.cacheControl] = "no-store"
        return response
    }

    private static func error(_ error: OAuthError) -> Response {
        .json(.init(code: error.status), error.json)
    }

    private func overLimit(
        _ limiter: AttemptLimiter, _ request: Request, _ context: ServerRequestContext
    ) -> Response? {
        guard let wait = limiter.take(address(request, context)) else { return nil }
        var response = Self.error(OAuthError(.tooManyRequests, "You have exceeded the rate limit for these requests"))
        response.headers[.retryAfter] = Self.wholeSeconds(wait)
        return response
    }

    private static func wholeSeconds(_ wait: Milliseconds) -> String { String((wait + 999) / 1000) }

    /// What limits are counted by.
    private func address(_ request: Request, _ context: ServerRequestContext) -> String {
        ClientAddress.withoutPort(request.clientAddress(context, trust: config.trustProxy))
    }

    private static var tooLarge: Response {
        .rpcError(.contentTooLarge, code: -32700, "Request too large")
    }

    /// Nil when it's larger than `limit`.
    private static func body(_ request: Request, _ limit: Int) async throws -> ByteBuffer? {
        do {
            return try await request.body.collect(upTo: limit)
        } catch is NIOTooManyBytesError {
            return nil
        }
    }

    /// The form posted, empty if it was sent as anything else. Nil when it's larger than `limit`.
    private static func form(_ request: Request, _ limit: Int) async throws -> URLForm? {
        guard let body = try await body(request, limit) else { return nil }
        let type = (request.headers[.contentType] ?? "").prefix { $0 != ";" && $0 != " " }
        guard type.lowercased() == "application/x-www-form-urlencoded" else { return URLForm() }
        return URLForm(encoded: String(buffer: body))
    }
}

extension URLForm {
    /// OAuth allows each parameter once (RFC 6749 section 3.1). Taking either of two would let whoever
    /// checked the other be fooled.
    fileprivate func optional(_ name: String) throws(OAuthError) -> String? {
        let values = values(name)
        guard values.count <= 1 else { throw OAuthError(.invalidRequest, "\(name) is repeated") }
        return values.first
    }

    fileprivate func required(_ name: String) throws(OAuthError) -> String {
        guard let value = try optional(name) else { throw OAuthError(.invalidRequest, "\(name) is required") }
        return value
    }
}

extension Response {
    fileprivate static func page(_ status: HTTPResponse.Status, _ page: SignInPage) -> Response {
        var response = Response(
            status: status, headers: [.contentType: "text/html; charset=utf-8"],
            body: .init(byteBuffer: ByteBuffer(string: page.html)))
        response.headers[.contentSecurityPolicy] = page.contentSecurityPolicy
        response.headers[.xContentTypeOptions] = "nosniff"
        response.headers[.xFrameOptions] = "DENY"
        response.keepPrivate()
        return response
    }

    fileprivate static func page(_ failure: DeviceSignIns.Failure) -> Response {
        .page(.init(code: failure.status), .message(title: failure.title, failure.message))
    }

    fileprivate static func redirect(_ status: HTTPResponse.Status, _ location: String) -> Response {
        var response = Response(status: status, headers: [.location: location])
        response.keepPrivate()
        return response
    }

    /// Pages and redirects carry sealed requests and codes: keep them out of caches and Referer headers.
    private mutating func keepPrivate() {
        headers[.cacheControl] = "no-store"
        headers[.referrerPolicy] = "no-referrer"
    }
}

extension HTTPField.Name {
    fileprivate static let xFrameOptions = known("X-Frame-Options")
    fileprivate static let referrerPolicy = known("Referrer-Policy")

    private static func known(_ name: String) -> HTTPField.Name {
        guard let name = HTTPField.Name(name) else { preconditionFailure("not a header name") }
        return name
    }
}

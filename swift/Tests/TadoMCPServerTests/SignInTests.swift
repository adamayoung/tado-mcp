import Crypto
import Foundation
import HTTPTypes
import Hummingbird
import HummingbirdTesting
import Logging
import NIOCore
import TadoKit
import Testing
import TestSupport

@testable import TadoMCPServer
@testable import TadoOAuth

/// Signing in, over the whole app and a fake tado, with a clock the tests move. The same cases as the
/// TypeScript server's `test/oauth/flow.test.ts`; `parity/` holds both servers to more over HTTP.
struct SignInTests {
    typealias Answer = AppTests.Answer

    static let claude = "https://claude.ai/api/mcp/auth_callback"
    static let origin = "https://mcp.example.com"
    static let passphrase = "correct horse battery staple"
    static let verifier = String(repeating: "v", count: 43)
    static let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URLEncodedString()

    let tado = FakeTado()
    let logs = CapturedLogs()
    let clock = TestClock(1_796_000_000_000)

    func withApp(
        _ environment: [String: String] = [:], _ test: @escaping @Sendable (Browser) async throws -> Void
    ) async throws {
        let config = try Config(
            environment: ConfigTests.base.merging(["AUTH_FAILURE_LIMIT": "3"]) { $1 }.merging(environment) { $1 })
        let logger = JSONLogHandler.logger(.debug, sink: logs.append)
        let app = try await buildApp(config, .init(transport: tado, logger: logger, clock: clock.now))
        try await app.test(.live) { http in
            try await test(Browser(http: AppTests.Client(http: http, token: "")))
        }
        #expect(logs.leaks([Self.passphrase, Self.verifier, "Home 1234"]).isEmpty)
    }

    /// A client app and the browser it opens.
    struct Browser: Sendable {
        let http: AppTests.Client

        func form(_ path: String, _ fields: [String: String], headers: [String: String] = [:]) async throws -> Answer {
            let form = URLForm(fields.map { .init($0.key, $0.value) })
            let type = ["Content-Type": "application/x-www-form-urlencoded"]
            return try await http.send(.post, path, headers: type.merging(headers) { $1 }, body: form.encoded)
        }

        func register(_ uris: [String] = [claude], name: String = "Claude") async throws -> Answer {
            let body: JSON = [
                "redirect_uris": .array(uris.map(JSON.string)), "client_name": .string(name),
                "token_endpoint_auth_method": "none",
            ]
            return try await http.send(
                .post, "/register", headers: ["Content-Type": "application/json"], body: body.text())
        }

        func clientID(_ uris: [String] = [claude], name: String = "Claude") async throws -> String {
            try #require(try await register(uris, name: name).json()["client_id"] as? String)
        }

        func authorize(_ clientID: String, _ changes: [String: String] = [:]) async throws -> Answer {
            let fields = [
                "response_type": "code", "client_id": clientID, "redirect_uri": claude, "code_challenge": challenge,
                "code_challenge_method": "S256", "state": "xyz", "resource": "\(origin)/mcp",
            ].merging(changes) { $1 }
            let query = URLForm(fields.map { .init($0.key, $0.value) }).encoded
            return try await http.send(.get, "/authorize?\(query)")
        }

        /// Register, authorize and enter the passphrase: the page asking to approve in tado.
        func start(_ passphrase: String = passphrase) async throws -> (clientID: String, page: Answer) {
            let id = try await clientID()
            let page = try await authorize(id)
            let request = try page.hidden("request")
            return (id, try await form("/login", ["request": request, "passphrase": passphrase]))
        }

        func poll(_ device: String) async throws -> Answer {
            try await form("/login/poll", ["device": device])
        }

        func exchange(_ clientID: String, _ code: String, _ changes: [String: String] = [:]) async throws -> Answer {
            try await form(
                "/token",
                [
                    "grant_type": "authorization_code", "client_id": clientID, "code": code, "code_verifier": verifier,
                    "redirect_uri": claude, "resource": "\(origin)/mcp",
                ].merging(changes) { $1 })
        }

        func refresh(_ clientID: String, _ token: String) async throws -> Answer {
            try await form(
                "/token", ["grant_type": "refresh_token", "client_id": clientID, "refresh_token": token])
        }

        func listHomes(_ token: String) async throws -> Answer {
            try await AppTests.Client(http: http.http, token: token)
                .post(AppTests.rpc("tools/call", #"{"name":"list_homes","arguments":{}}"#))
        }
    }

    /// The whole sign-in, approved in tado.
    func signIn(_ browser: Browser) async throws -> (clientID: String, device: String, poll: Answer) {
        let (id, page) = try await browser.start()
        tado.update { $0.device = .approved }
        let device = try page.hidden("device")
        return (id, device, try await browser.poll(device))
    }

    func tokens(_ browser: Browser) async throws -> (clientID: String, access: String, refresh: String) {
        let (id, _, poll) = try await signIn(browser)
        let answer = try await browser.exchange(id, try poll.code())
        #expect(answer.status == 200)
        let access = try #require(answer.json()["access_token"] as? String)
        return (id, access, try #require(answer.json()["refresh_token"] as? String))
    }

    // MARK: Registering and authorizing

    @Test func `lets web pages read what browser clients need, and nothing else`() async throws {
        try await withApp { browser in
            let paths = [
                "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp", "/token",
                "/register",
            ]
            for path in paths {
                let preflight = try await browser.http.send(
                    .options, path, headers: ["Access-Control-Request-Headers": "content-type"])
                #expect(preflight.status == 204)
                #expect(preflight.headers[.accessControlAllowOrigin] == "*")
                #expect(preflight.headers[.accessControlAllowHeaders] == "content-type")
                let refused = try await browser.http.send(.delete, path)
                #expect(refused.status == 405)
                #expect(refused.headers[.allow]?.isEmpty == false)
            }
            for path in ["/authorize", "/login"] {
                let answer = try await browser.http.send(.options, path)
                #expect(answer.headers[.accessControlAllowOrigin] == nil)
            }
        }
    }

    @Test func `refuses registrations it can't read, without quoting them`() async throws {
        try await withApp { browser in
            for body in ["", "{", "[]", "{}", #"{"redirect_uris":"private"}"#, #"{"redirect_uris":[1]}"#] {
                let answer = try await browser.http.send(.post, "/register", body: body)
                #expect(answer.status == 400)
                #expect(try answer.json()["error"] as? String == "invalid_client_metadata")
                #expect(!answer.text.contains("private"))
            }
            let large = String(repeating: "x", count: 200_000)
            #expect(try await browser.register([large]).status == 413)
        }
    }

    /// Browsers read a quote with an accent on it as a quote; Swift strings don't.
    @Test func `escapes a hostile client name`() async throws {
        try await withApp { browser in
            let name = "\"\u{301}><\u{338}script>alert(1)</script>"
            let id = try await browser.clientID(name: name)
            let page = try await browser.authorize(id)
            #expect(page.status == 200)
            #expect(!page.text.unicodeScalars.contains("<\u{338}script".unicodeScalars))
            #expect(page.text.contains("&lt;\u{338}script&gt;alert(1)&lt;/script&gt;"))
        }
    }

    @Test func `answers a loopback app on the port it's listening on now`() async throws {
        try await withApp { browser in
            let id = try await browser.clientID(["http://localhost:3118/cb"])
            let page = try await browser.authorize(id, ["redirect_uri": "http://localhost:4000/cb"])
            #expect(page.status == 200)
            #expect(page.headers[.contentSecurityPolicy]?.contains("form-action 'self' http://localhost:4000;") == true)
            #expect(page.text.contains("<strong>this computer</strong> (localhost:4000)"))
            let bad = try await browser.authorize(
                id, ["redirect_uri": "http://localhost:4000/cb", "code_challenge": ""])
            #expect(bad.status == 302)
            #expect(bad.headers[.location]?.hasPrefix("http://localhost:4000/cb?error=invalid_request&") == true)
            // Registered without a user part, so it can't be asked for with one.
            let user = try await browser.authorize(id, ["redirect_uri": "http://a:b@localhost:4000/cb"])
            #expect(user.status == 400)
            #expect(user.headers[.location] == nil)
        }
    }

    @Test func `refuses repeated parameters`() async throws {
        try await withApp { browser in
            let id = try await browser.clientID()
            let twice = try await browser.http.send(
                .get, "/authorize?client_id=\(id)&redirect_uri=https://evil.example&redirect_uri=\(Self.claude)")
            #expect(twice.status == 400)
            #expect(twice.headers[.location] == nil)
            let state = try await browser.http.send(
                .get,
                "/authorize?client_id=\(id)&response_type=code&state=a&state=b&code_challenge_method=S256"
                    + "&code_challenge=\(Self.challenge)")
            #expect(state.status == 302)
            #expect(state.headers[.location]?.hasPrefix("\(Self.claude)?error=invalid_request&") == true)
        }
    }

    // MARK: Signing in

    @Test func `asks for the passphrase before tado, and limits guesses even when they race`() async throws {
        try await withApp { browser in
            let id = try await browser.clientID()
            let request = try await browser.authorize(id).hidden("request")
            let statuses = try await withThrowingTaskGroup { group in
                for _ in 0..<20 {
                    group.addTask {
                        try await browser.form("/login", ["request": request, "passphrase": "wrong guess"]).status
                    }
                }
                return try await group.reduce(into: []) { $0.append($1) }
            }
            #expect(statuses.filter { $0 == 401 }.count == 3)
            #expect(statuses.filter { $0 == 429 }.count == 17)
            // Even the right one now, until the window ends.
            let blocked = try await browser.start().page
            #expect(blocked.status == 429)
            #expect(blocked.headers[.retryAfter] == "900")
            #expect(tado.current.deviceStarts == 0)
            clock.advance(seconds: 900)
            #expect(try await browser.start().page.status == 200)
        }
        #expect(logs.leaks(["wrong guess"]).isEmpty)
    }

    @Test func `asks tado no faster than it wants, then redirects with code, state and iss`() async throws {
        try await withApp { browser in
            let page = try await browser.start().page
            #expect(!page.text.contains("device-code-"))
            let device = try page.hidden("device")
            #expect(try await browser.poll(device).text == #"{"status":"pending","interval":5}"#)
            tado.update { $0.device = .approved }
            clock.advance(seconds: 4)
            #expect(try await browser.poll(device).text == #"{"status":"pending","interval":5}"#)
            #expect(tado.current.devicePolls == 1)

            clock.advance(seconds: 1)
            let redirect = try await browser.poll(device).redirect()
            #expect(redirect.hasPrefix("\(Self.claude)?code="))
            #expect(redirect.hasSuffix("&state=xyz&iss=https%3A%2F%2Fmcp.example.com%2F"))
        }
    }

    @Test func `gives a lost answer again, for one exchange and five minutes only`() async throws {
        try await withApp { browser in
            // As if this answer never reached the browser.
            let (id, device, poll) = try await signIn(browser)
            clock.advance(seconds: 120)
            let again = try await browser.poll(device)
            #expect(tado.current.devicePolls == 1)
            // The first code lasted a minute.
            #expect(try await browser.exchange(id, try poll.code()).status == 400)
            let exchanged = try await browser.exchange(id, try again.code())
            // Still counted from when tado issued its token.
            #expect(try exchanged.json()["expires_in"] as? Int == 599 - 60 - 120)

            clock.advance(seconds: 120)
            let button = try await browser.form("/login/complete", ["device": device])
            #expect(button.status == 303)
            let code = try #require(
                URLForm(encoded: button.location.drop { $0 != "?" }.dropFirst()).values("code").first)
            #expect(try await browser.exchange(id, code).status == 400)

            clock.advance(seconds: 61)
            let late = try await browser.poll(device)
            #expect(try late.json()["status"] as? String == "failed")
        }
    }

    @Test func `gives racing checks one tado sign-in`() async throws {
        try await withApp { browser in
            let (id, page) = try await browser.start()
            let device = try page.hidden("device")
            tado.update {
                $0.device = .approved
                $0.delay = .milliseconds(20)
            }
            let codes = try await withThrowingTaskGroup { group in
                for _ in 0..<50 { group.addTask { try await browser.poll(device).code() } }
                return try await group.reduce(into: Set<String>()) { $0.insert($1) }
            }
            #expect(codes.count == 50)
            #expect(tado.current.devicePolls == 1)
            #expect(tado.current.apiCalls == 2)
            // And however many codes went out, one can be exchanged.
            let wins = try await withThrowingTaskGroup { group in
                for code in codes { group.addTask { try await browser.exchange(id, code).status == 200 } }
                return try await group.reduce(0) { $0 + ($1 ? 1 : 0) }
            }
            #expect(wins == 1)
        }
    }

    @Test func `keeps waiting when a check fails, and stops when tado says it's over`() async throws {
        try await withApp { browser in
            let device = try await browser.start().page.hidden("device")
            tado.update { $0.loginDown = true }
            #expect(try await browser.poll(device).text == #"{"status":"pending","interval":10}"#)
            clock.advance(seconds: 5)
            tado.update { $0.loginDown = false }
            tado.update { $0.device = .slowDown }
            #expect(try await browser.poll(device).text == #"{"status":"pending","interval":10}"#)
            clock.advance(seconds: 296)
            let polls = tado.current.devicePolls
            #expect(try await browser.poll(device).status == 400)
            #expect(tado.current.devicePolls == polls)
        }
    }

    @Test func `says the same for a declined sign-in and an account that isn't allowed`() async throws {
        try await withApp(["ALLOWED_USERS": "someone@example.com"]) { browser in
            let refused = try await signIn(browser).poll
            let device = try await browser.start().page.hidden("device")
            tado.update { $0.device = .denied }
            let declined = try await browser.poll(device)
            #expect(refused.status == 403 && declined.status == 403)
            #expect(refused.text == declined.text)
            tado.update { $0.account = " Someone@Example.com " }
            #expect(try await signIn(browser).poll.redirect().isEmpty == false)
        }
    }

    @Test func `needs a tado X home, and doesn't share quota between accounts`() async throws {
        try await withApp { browser in
            tado.update { $0.quotaUsedUp = true }
            #expect(try await signIn(browser).poll.status == 502)
            tado.update { $0.quotaUsedUp = false }
            tado.update { $0.homes = [1: "PRE_LINE_X"] }
            #expect(try await signIn(browser).poll.status == 400)
            tado.update { $0.homes = [1: "PRE_LINE_X", 2: "LINE_X"] }
            let access = try await tokens(browser).access
            #expect(try await browser.listHomes(access).text.contains(#""homeId":2,"#))
        }
    }

    // MARK: Refreshing

    @Test func `refreshes tado once for 50 racing refreshes, and for a repeat`() async throws {
        try await withApp { browser in
            let (id, _, refresh) = try await tokens(browser)
            tado.update { $0.delay = .milliseconds(20) }
            let answers = try await withThrowingTaskGroup { group in
                for _ in 0..<50 { group.addTask { try await browser.refresh(id, refresh).text } }
                return try await group.reduce(into: Set<String>()) { $0.insert($1) }
            }
            clock.advance(seconds: 299)
            let repeated = try await browser.refresh(id, refresh)
            #expect(answers == [repeated.text])
            #expect(repeated.status == 200)
            #expect(tado.current.refreshes == 1)

            // Later on, a replay reaches tado, which has revoked it.
            clock.advance(seconds: 1)
            let replay = try await browser.refresh(id, refresh)
            #expect(replay.status == 400)
            #expect(try replay.json()["error"] as? String == "invalid_grant")
        }
    }

    @Test func `mirrors tado's rotation through many refreshes`() async throws {
        try await withApp { browser in
            let first = try await tokens(browser)
            var (access, refresh) = (first.access, first.refresh)
            for round in 1...5 {
                clock.advance(minutes: 60 * 24)
                #expect(try await browser.listHomes(access).status == 401)
                let answer = try await browser.refresh(first.clientID, refresh)
                access = try #require(answer.json()["access_token"] as? String)
                refresh = try #require(answer.json()["refresh_token"] as? String)
                #expect(try answer.json()["expires_in"] as? Int == 539)
                #expect(tado.current.refreshes == round)
                #expect(try await browser.listHomes(access).status == 200)
            }
            clock.advance(minutes: 60 * 24 * 30)
            #expect(try await browser.refresh(first.clientID, refresh).status == 400)
            #expect(tado.current.refreshes == 5)
        }
    }

    @Test func `keeps the sign-in when tado is down`() async throws {
        try await withApp { browser in
            let (id, _, refresh) = try await tokens(browser)
            for isUp in [true, false] {
                tado.update {
                    $0.loginDown = isUp
                    $0.unreachable = !isUp
                }
                let down = try await browser.refresh(id, refresh)
                #expect(down.status == 500)
                #expect(try down.json()["error"] as? String == "server_error")
            }
            tado.update {
                $0.loginDown = false
                $0.unreachable = false
            }
            #expect(try await browser.refresh(id, refresh).status == 200)
        }
    }

    @Test func `audits each step`() async throws {
        try await withApp { browser in
            let (id, access, refresh) = try await tokens(browser)
            _ = try await browser.listHomes(access)
            _ = try await browser.refresh(id, refresh)
            #expect(logs.leaks([id, access, refresh]).isEmpty)
        }
        let audits = logs.lines.filter { $0.contains(#""msg":"audit""#) }
        #expect(audits.count == 4)
        for (line, step) in zip(audits, [#""login_started""#, #""login""#, #""list_homes""#, #""refresh""#]) {
            #expect(line.contains(step))
        }
    }

    @Test(arguments: [
        ("Basic YWJjOg==", "abc"), ("basic  YSUzQWI6c2VjcmV0", "a:b"), ("Basic OnNlY3JldA==", nil),
        ("Basic YWJj", nil), ("Basic !!", nil), ("Basic JTo=", nil), ("Bearer YWJjOg==", nil), (nil, nil),
    ])
    func `reads a client id from a Basic header`(header: String?, user: String?) {
        #expect(OAuthRoutes.basicUser(header) == user)
    }
}

extension AppTests.Answer {
    /// The value of a hidden form field.
    func hidden(_ name: String) throws -> String {
        let marker = #"name="\#(name)" value=""#
        let start = try #require(text.range(of: marker)).upperBound
        return String(text[start...].prefix { $0 != "\"" })
    }

    var location: String { headers[.location] ?? "" }

    func redirect() throws -> String { try #require(json()["redirect"] as? String) }

    func code() throws -> String {
        try #require(URLForm(encoded: redirect().drop { $0 != "?" }.dropFirst()).values("code").first)
    }
}

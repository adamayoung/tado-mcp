import Foundation
import Synchronization
public import TadoKit

/// A fake tado behind `TadoTransport`, with the same behaviour as `test/fakeTado.ts`.
///
/// Data answers come from fixtures keyed `"<host> <path>"`, e.g. `"hops /homes/1234/rooms"`. Writes
/// are recorded and answer 204 unless a fixture keyed `"<METHOD> <host> <path>"` says otherwise.
public final class FakeTado: TadoTransport {
    public static let email = "user@example.com"
    public static let accessToken = "tado-access-test"
    public static let home = Home(id: 1234, name: "Home", timeZone: "Europe/London")

    public struct Write: Sendable, Equatable {
        public let request: String
        public let body: String?

        public init(request: String, body: String?) {
            self.request = request
            self.body = body
        }
    }

    public struct Unreachable: Error {}

    public enum Device: String, Sendable {
        case pending = "authorization_pending"
        case slowDown = "slow_down"
        case denied = "access_denied"
        case expired = "expired_token"
        case approved
    }

    public struct State: Sendable {
        public var fixtures: [String: TadoResponse] = [:]
        public var writes: [Write] = []
        public var apiCalls = 0
        public var remaining = 19_000
        /// Answer every data call with 429, as when the account's daily quota is used up.
        public var quotaUsedUp = false
        public var unreachable = false

        /// What tado says about the device code next. Approving is good for one exchange.
        public var device = Device.pending
        public var deviceStarts = 0
        public var devicePolls = 0
        public var refreshes = 0
        /// Fail the token endpoint with 503.
        public var loginDown = false
        /// Before answering a token request or `/me`, for tests that race.
        public var delay = Duration.zero
        /// Who signs in, and their homes: id -> generation.
        public var account = FakeTado.email
        public var homes = [FakeTado.home.id: "LINE_X"]
        var issued = 0
        var accessTokens: Set = [FakeTado.accessToken]
        var refreshTokens: Set<String> = []

        mutating func issueTokens() -> String {
            issued += 1
            accessTokens.insert("tado-access-\(issued)")
            refreshTokens.insert("tado-refresh-\(issued)")
            return #"{"access_token":"tado-access-\#(issued)","refresh_token":"tado-refresh-\#(issued)","#
                + #""expires_in":599,"token_type":"bearer"}"#
        }
    }

    private let state = Mutex(State())

    public init() {}

    public var current: State { state.withLock { $0 } }

    public func update(_ change: (inout sending State) -> Void) {
        state.withLock { change(&$0) }
    }

    public func fixture(_ key: String, status: Int = 200, _ body: String) {
        update { $0.fixtures[key] = TadoResponse(status: status, body: Data(body.utf8)) }
    }

    public func send(_ request: TadoRequest) async throws -> TadoResponse {
        let delay = current.delay
        if delay > .zero, request.host == .login || request.url.path().hasSuffix("/me") {
            try await Task.sleep(for: delay)
        }
        if request.host == .login { return try login(request) }
        return try state.withLock { state in
            state.apiCalls += 1
            state.remaining -= 1
            if state.unreachable { throw Unreachable() }
            let quota = [
                "ratelimit-policy": #""perday";q=20000;w=86400"#,
                "ratelimit": state.quotaUsedUp ? #""perday";r=0;t=3600"# : #""perday";r=\#(state.remaining)"#,
            ]
            func answer(_ status: Int, _ body: Data = Data("{}".utf8)) -> TadoResponse {
                TadoResponse(status: status, headers: quota, body: body)
            }
            if state.quotaUsedUp { return answer(429) }
            guard let token = request.accessToken?.value, state.accessTokens.contains(token) else { return answer(401) }

            var key = "\(request.host.rawValue) \(request.url.path())"
            if request.method != .get {
                key = "\(request.method.rawValue) \(key)"
                state.writes.append(
                    Write(request: key, body: request.body.map { String(decoding: $0, as: UTF8.self) }))
            }
            if let fixture = state.fixtures[key] { return answer(fixture.status, fixture.body) }
            if key == "my /api/v2/me" {
                let homes = state.homes.keys.sorted().map { #"{"id":\#($0),"name":"Home \#($0)"}"# }
                let body = #"{"email":"\#(state.account)","homes":[\#(homes.joined(separator: ","))]}"#
                return answer(200, Data(body.utf8))
            }
            if let id = Int(key.replacing("my /api/v2/homes/", with: "")), let generation = state.homes[id] {
                let body =
                    #"{"id":\#(id),"name":"Home \#(id)","dateTimeZone":"Europe/London","generation":"\#(generation)"}"#
                return answer(200, Data(body.utf8))
            }
            return request.method == .get ? answer(404) : answer(204, Data())
        }
    }

    /// tado's OAuth server: `/device_authorize` and `/token`.
    private func login(_ request: TadoRequest) throws -> TadoResponse {
        let form = URLForm(encoded: String(decoding: request.body ?? Data(), as: UTF8.self))
        func field(_ name: String) -> String { form.values(name).first ?? "" }
        func answer(_ status: Int, _ body: String) -> TadoResponse {
            TadoResponse(status: status, body: Data(body.utf8))
        }

        return try state.withLock { state in
            if state.unreachable { throw Unreachable() }
            guard request.accessToken == nil, field("client_id") == defaultTadoClientID else {
                return answer(400, #"{"error":"invalid_client"}"#)
            }
            if request.url.path() == "/oauth2/device_authorize" {
                state.deviceStarts += 1
                return answer(
                    200,
                    #"{"device_code":"device-code-\#(state.deviceStarts)","user_code":"ABC123","interval":5,"#
                        + #""expires_in":300,"verification_uri":"https://login.tado.com/oauth2/device"}"#)
            }
            if state.loginDown { return answer(503, "{}") }
            if field("grant_type") == "refresh_token" {
                state.refreshes += 1
                // Each refresh token works once, and using one twice is what ends a real sign-in.
                guard state.refreshTokens.remove(field("refresh_token")) != nil else {
                    return answer(400, #"{"error":"invalid_grant"}"#)
                }
                return answer(200, state.issueTokens())
            }
            state.devicePolls += 1
            guard state.device == .approved else { return answer(400, #"{"error":"\#(state.device.rawValue)"}"#) }
            state.device = .expired
            return answer(200, state.issueTokens())
        }
    }
}

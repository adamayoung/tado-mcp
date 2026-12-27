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

    public struct State: Sendable {
        public var fixtures: [String: TadoResponse] = [:]
        public var writes: [Write] = []
        public var apiCalls = 0
        public var remaining = 19_000
        /// Answer every data call with 429, as when the account's daily quota is used up.
        public var quotaUsedUp = false
        public var unreachable = false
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
        try state.withLock { state in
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
            guard request.accessToken.value == Self.accessToken else { return answer(401) }

            var key = "\(request.host.rawValue) \(request.url.path())"
            if request.method != .get {
                key = "\(request.method.rawValue) \(key)"
                state.writes.append(
                    Write(request: key, body: request.body.map { String(decoding: $0, as: UTF8.self) }))
            }
            if let fixture = state.fixtures[key] { return answer(fixture.status, fixture.body) }
            return request.method == .get ? answer(404) : answer(204, Data())
        }
    }
}

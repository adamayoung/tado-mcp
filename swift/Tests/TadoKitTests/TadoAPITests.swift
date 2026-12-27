import Foundation
import Testing
import TestSupport

@testable import TadoKit

struct TadoAPITests {
    let tado = FakeTado()
    let logs = CapturedLogs()
    let quota = QuotaTracker()
    let session = TadoSession(email: FakeTado.email, accessToken: FakeTado.accessToken, homes: [])
    let manual = "homes/1234/rooms/1/manualControl"

    var api: TadoAPI { TadoAPI(transport: tado, session: session, quota: quota, logger: logs.logger) }

    @Test func `sends a JSON body, answers nil for 204, and logs no body`() async throws {
        let answer = try await api.send(.post, to: .hops, manual, body: ["temperature": ["value": 21.5]])
        #expect(answer == nil)
        #expect(
            tado.current.writes == [
                .init(request: "POST hops /\(manual)", body: #"{"temperature":{"value":21.5}}"#)
            ])
        #expect(quota.snapshot(account: session.accountKey)?.remaining == 18_999)
        #expect(logs.leaks(["21.5", "1234"]).isEmpty)
    }

    @Test func `sends no body for DELETE, and returns a body tado sends`() async throws {
        tado.fixture("DELETE hops /\(manual)", #"{"ok":true}"#)
        #expect(try await api.send(.delete, to: .hops, manual) == Data(#"{"ok":true}"#.utf8))
        #expect(tado.current.writes.map(\.body) == [nil])
    }

    @Test(arguments: [
        (401, TadoError.auth), (403, .forbidden), (404, .notFound), (422, .rejected(status: 422)),
        (500, .upstream("tado could not answer")), (302, .upstream("Could not reach tado")),
        (200, .upstream("Unexpected answer from tado")),
    ])
    func `maps failures`(status: Int, expected: TadoError) async {
        tado.fixture("hops /homes/1234/rooms", status: status, "")
        await #expect(throws: expected) { try await api.get([Int].self, from: .hops, "homes/1234/rooms") }
    }

    @Test func `stops calling once the quota is used up, and never retries`() async {
        tado.update { $0.quotaUsedUp = true }
        for _ in 0..<2 {
            await #expect(throws: TadoError.rateLimited(retryAfterSeconds: 3600)) {
                try await api.send(.post, to: .hops, "homes/1234/quickActions/boost")
            }
        }
        #expect(tado.current.apiCalls == 1)
    }

    @Test func `keeps Energy IQ out of the daily quota`() async {
        tado.update { $0.quotaUsedUp = true }
        await #expect(throws: TadoError.rateLimited(retryAfterSeconds: nil, dailyQuota: false)) {
            try await api.get([Int].self, from: .energy, "homes/1234/tariffs")
        }
        #expect(quota.snapshot(account: session.accountKey) == nil)
    }

    @Test func `says so when tado can't be reached`() async {
        tado.update { $0.unreachable = true }
        await #expect(throws: TadoError.upstream("Could not reach tado")) { try await api.getMe() }
        #expect(tado.current.apiCalls == 1)
    }

    @Test func `reads the account and a home`() async throws {
        tado.fixture("my /api/v2/me", #"{"email":"user@example.com","homes":[{"id":1234,"name":"Home"}],"x":1}"#)
        tado.fixture(
            "my /api/v2/homes/1234",
            #"{"id":1234,"name":"Home","dateTimeZone":"Europe/London","generation":"LINE_X"}"#)
        #expect(try await api.getMe().homes.map(\.id) == [1234])
        #expect(try await api.getHome(1234).generation == "LINE_X")
        tado.fixture("my /api/v2/me", #"{"email":"","homes":[]}"#)
        await #expect(throws: TadoError.upstream("Unexpected answer from tado")) { try await api.getMe() }
    }
}

struct TadoPathTests {
    @Test func `accepts ids`() throws {
        #expect(try TadoPath.id(42) == "42")
        #expect(try TadoPath.opaqueID("0b7c1a2e-1d2f-4c3b-9a8e-123456789abc") == "0b7c1a2e-1d2f-4c3b-9a8e-123456789abc")
        #expect(try TadoPath.serial("VA0123456789") == "VA0123456789")
    }

    @Test(arguments: ["", "../x", "a/b", "a?b", "a b", "%2e", String(repeating: "a", count: 65), "ä"])
    func `refuses text that could change the path`(text: String) {
        #expect(throws: TadoError.self) { try TadoPath.opaqueID(text) }
        #expect(throws: TadoError.self) { try TadoPath.serial(text) }
    }

    @Test func `refuses ids that aren't above zero`() {
        #expect(throws: TadoError.self) { try TadoPath.id(0) }
        #expect(throws: TadoError.self) { try TadoPath.id(-1) }
    }

    @Test(arguments: ["../other", "https://evil.example/", "//evil.example/x", "a/../../../x", "/x"])
    func `never leaves the host's base`(path: String) {
        #expect(TadoPath.url(.my, path) == nil)
    }

    @Test func `keeps a query we built`() {
        #expect(
            TadoPath.url(.minder, "homes/1/runningTimes?from=2026-12-01")?.absoluteString
                == "https://minder.tado.com/v1/homes/1/runningTimes?from=2026-12-01")
    }
}

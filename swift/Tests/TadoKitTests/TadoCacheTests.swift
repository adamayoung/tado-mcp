import Synchronization
import Testing
import TestSupport

@testable import TadoKit

struct TadoCacheTests {
    let clock = TestClock()
    let cache: TadoCache
    let loads = Counter()

    init() {
        cache = TadoCache(now: clock.now, maxEntries: 3)
    }

    final class Counter: Sendable {
        private let count = Mutex(0)
        var value: Int { count.withLock { $0 } }
        func next() -> Int {
            count.withLock {
                $0 += 1; return $0
            }
        }
    }

    /// A load that waits until the test lets it finish.
    struct Gate: Sendable {
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<String>.makeStream()

        func load() async -> String {
            started.continuation.yield()
            for await value in release.stream { return value }
            return "never released"
        }

        func waitUntilStarted() async {
            for await _ in started.stream { return }
        }
    }

    func get(
        _ key: String = "k", account: String = "a", limit: Int? = 100, maxAge: Milliseconds? = nil,
        load: (@Sendable () async throws -> String)? = nil
    ) async throws -> Cached<String> {
        let loads = loads
        return try await cache.get(
            account: account, kind: .roomState, key: key, dailyLimit: limit, maxAge: maxAge,
            load: load ?? { "v\(loads.next())" })
    }

    @Test func `serves from cache within the lifetime, then reloads`() async throws {
        #expect(try await get().value == "v1")
        clock.advance(minutes: 14)
        let cached = try await get()
        #expect(cached.value == "v1" && cached.fromCache && cached.asOf == 1_000_000)
        #expect(try await get(maxAge: 0).value == "v2")
        clock.advance(minutes: 16)
        let fresh = try await get()
        #expect(fresh.value == "v3" && !fresh.fromCache)
    }

    @Test func `uses shorter lifetimes on a tado subscription`() {
        #expect(CacheKind.roomState.lifetime(dailyLimit: 100) == 15 * 60_000)
        #expect(CacheKind.roomState.lifetime(dailyLimit: nil) == 15 * 60_000)
        #expect(CacheKind.roomState.lifetime(dailyLimit: 20_000) == 2 * 60_000)
    }

    @Test func `shares one load between 50 concurrent requests`() async throws {
        try await withThrowingTaskGroup(of: String.self) { group in
            for _ in 0..<50 { group.addTask { try await get().value } }
            for try await value in group { #expect(value == "v1") }
        }
        #expect(loads.value == 1)
    }

    @Test func `one caller giving up doesn't cancel the load for the others`() async throws {
        let gate = Gate()
        let first = Task {
            try await get {
                try Task.checkCancellation(); return await gate.load()
            }
        }
        await gate.waitUntilStarted()
        first.cancel()
        gate.release.continuation.yield("done")
        #expect(try await first.value.value == "done")
        #expect(try await get().value == "done")
    }

    @Test func `serves a stale entry when the quota is used up, and fails without one`() async throws {
        _ = try await get()
        clock.advance(minutes: 60)
        let usedUp: @Sendable () async throws -> String = { throw TadoError.rateLimited(retryAfterSeconds: 60) }
        let stale = try await get(load: usedUp)
        #expect(stale.value == "v1" && stale.stale && stale.fromCache)
        await #expect(throws: TadoError.rateLimited(retryAfterSeconds: 60)) { try await get("other", load: usedUp) }
        await #expect(throws: TadoError.upstream("down")) { try await get { throw TadoError.upstream("down") } }
        // A failed load isn't remembered.
        #expect(try await get().value == "v2")
    }

    @Test func `keeps accounts apart, evicts the oldest and can invalidate`() async throws {
        for key in ["1", "2", "3", "4"] { _ = try await get(key) }  // 4 evicts 1
        _ = try await get("1")
        #expect(loads.value == 5)
        await cache.invalidate(account: "a", kind: .roomState, key: "4")
        _ = try await get("4")
        #expect(loads.value == 6)
        #expect(try await get("4", account: "b").value == "v7")
    }

    @Test(arguments: ["k", nil])
    func `doesn't cache a load that was in flight when a write changed the data`(key: String?) async throws {
        let gate = Gate()
        async let before = get { await gate.load() }
        await gate.waitUntilStarted()
        // A write lands while the read is still waiting on tado.
        await cache.invalidate(account: "a", kind: .roomState, key: key)
        // The next read starts its own load rather than joining the old one.
        #expect(try await get { "new" }.value == "new")
        gate.release.continuation.yield("old")
        #expect(try await before.value == "old")
        let after = try await get()
        #expect(after.value == "new" && after.fromCache)
    }
}

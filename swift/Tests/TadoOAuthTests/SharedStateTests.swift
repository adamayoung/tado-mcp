import Synchronization
import TadoKit
import Testing
import TestSupport

@testable import TadoOAuth

/// What must hold however requests race. CI runs these under the thread sanitizer too.
struct SharedStateTests {
    let clock = TestClock()

    @Test func `does racing work once, and gives everyone its result`() async {
        let work = SharedWork<Int>(keepFor: 1000, now: clock.now) { _ in true }
        let runs = Atomic(0)
        for round in 1...50 {
            let results = await withTaskGroup { group in
                for _ in 0..<50 {
                    group.addTask {
                        await work.result(for: "round \(round)") {
                            await Task.yield()
                            return runs.add(1, ordering: .relaxed).newValue
                        }
                    }
                }
                return await group.reduce(into: []) { $0.append($1) }
            }
            #expect(results.allSatisfy { $0.value == round })
            #expect(results.filter { !$0.isRepeat }.count == 1)
        }
    }

    @Test func `repeats a result until it lapses, and other keys don't share it`() async {
        let work = SharedWork<Int>(keepFor: 300_000, now: clock.now) { _ in true }
        #expect(await work.result(for: "a") { 1 } == (1, false))
        clock.advance(seconds: 299)
        #expect(await work.result(for: "a") { 2 } == (1, true))
        #expect(await work.result(for: "b") { 3 } == (3, false))
        clock.advance(seconds: 1)
        #expect(await work.result(for: "a") { 4 } == (4, false))
    }

    @Test func `starts afresh after a result that isn't final`() async {
        let work = SharedWork<Int>(keepFor: 300_000, now: clock.now) { $0 > 0 }
        for _ in 1...100 { #expect(await work.result(for: "a") { 0 } == (0, false)) }
        #expect(await work.result(for: "a") { 1 } == (1, false))
        #expect(await work.result(for: "a") { 2 } == (1, true))
    }

    /// A phone that drops its connection mid-refresh mustn't cost it the sign-in.
    @Test func `finishes work whose caller has gone away`() async {
        let work = SharedWork<Bool>(keepFor: 300_000, now: clock.now) { _ in true }
        let (started, start) = AsyncStream<Void>.makeStream()
        let caller = Task {
            await work.result(for: "a") {
                start.yield()
                try? await Task.sleep(for: .milliseconds(20))
                return !Task.isCancelled
            }
        }
        for await _ in started { break }
        caller.cancel()
        #expect(await work.result(for: "a") { false } == (true, true))
    }

    @Test func `redeems a code once, however many try`() async {
        let used = UsedCodes(now: clock.now)
        for round in 1...50 {
            let wins = await withTaskGroup { group in
                for _ in 0..<20 { group.addTask { used.consume("\(round)", until: 2_000_000) } }
                return await group.reduce(0) { $0 + ($1 ? 1 : 0) }
            }
            #expect(wins == 1)
        }
        clock.advance(seconds: 1000)
        #expect(used.consume("1", until: 3_000_000))
    }

    @Test func `counts failures, not successes, and blocks until the window ends`() {
        let limiter = AttemptLimiter(limit: 2, seconds: 60, now: clock.now)
        for _ in 1...5 { #expect(limiter.attempt("a") { true } == .passed) }
        #expect(limiter.attempt("a") { false } == .failed)
        clock.advance(seconds: 20)
        #expect(limiter.attempt("a") { false } == .failed)
        #expect(limiter.attempt("a") { true } == .blocked(retryAfter: 40_000))
        #expect(limiter.retryAfter("a") == 40_000)
        #expect(limiter.attempt("b") { true } == .passed)
        clock.advance(seconds: 40)
        #expect(limiter.retryAfter("a") == nil)
        #expect(limiter.attempt("a") { true } == .passed)
    }

    @Test func `lets no more guesses through than the limit when they come at once`() async {
        let limiter = AttemptLimiter(limit: 3, seconds: 60, now: clock.now)
        let checked = Atomic(0)
        await withTaskGroup { group in
            for _ in 0..<200 {
                group.addTask {
                    _ = limiter.attempt("a") {
                        checked.add(1, ordering: .relaxed)
                        return false
                    }
                }
            }
        }
        #expect(checked.load(ordering: .relaxed) == 3)
    }

    @Test func `takes up to the limit`() {
        let limiter = AttemptLimiter(limit: 2, seconds: 60, now: clock.now)
        #expect(limiter.take("a") == nil && limiter.take("a") == nil)
        #expect(limiter.take("a") == 60_000)
    }

    @Test func `stays bounded, dropping what lapses first`() {
        var map = ExpiringMap<Int>(capacity: 10)
        for index in 0..<1000 { map.set("\(index)", index, until: Milliseconds(5000 + index), at: 0) }
        #expect(map.entry("999", at: 0)?.value == 999)
        #expect(map.entry("0", at: 0) == nil)
        #expect((0..<1000).filter { map.entry("\($0)", at: 0) != nil }.count <= 10)
        #expect(map.entry("999", at: 5999) == nil)
    }
}

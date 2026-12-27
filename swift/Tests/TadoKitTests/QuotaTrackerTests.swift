import Testing
import TestSupport

@testable import TadoKit

struct QuotaTrackerTests {
    let clock = TestClock()

    @Test func `reads tado's policy and remaining headers`() {
        let full = RateLimitHeaders(headers: [
            "ratelimit-policy": #""perday";q=20000;w=86400"#, "ratelimit": #""perday";r=17833"#,
        ])
        #expect(full.limit == 20_000)
        #expect(full.windowSeconds == 86_400)
        #expect(full.remaining == 17_833)
        #expect(full.refillSeconds == nil)
        let used = RateLimitHeaders(headers: ["ratelimit": #""perday";r=0;t=7082"#])
        #expect(used.remaining == 0)
        #expect(used.refillSeconds == 7082)
        #expect(RateLimitHeaders(headers: ["ratelimit": "nonsense;r=;t=99999999999999999999"]).refillSeconds == nil)
    }

    @Test func `keeps the latest numbers per account and counts our calls`() {
        let quota = QuotaTracker(now: clock.now)
        quota.record(
            account: "a", status: 200,
            headers: ["ratelimit-policy": #""perday";q=100;w=86400"#, "ratelimit": #""perday";r=50"#])
        quota.record(account: "a", status: 200, headers: ["ratelimit": #""perday";r=49"#])
        let snapshot = quota.snapshot(account: "a")
        #expect(snapshot?.limit == 100)
        #expect(snapshot?.remaining == 49)
        #expect(snapshot?.callsSinceStart == 2)
        #expect(quota.snapshot(account: "b") == nil)
        #expect(quota.blockedForSeconds(account: "a") == 0)
    }

    @Test func `blocks until the refill time after a 429 or zero remaining`() {
        let quota = QuotaTracker(now: clock.now)
        quota.record(account: "a", status: 429, headers: ["ratelimit": #""perday";r=0;t=120"#])
        #expect(quota.blockedForSeconds(account: "a") == 120)
        clock.advance(seconds: 60)
        #expect(quota.blockedForSeconds(account: "a") == 60)
        clock.advance(seconds: 61)
        #expect(quota.blockedForSeconds(account: "a") == 0)
        quota.record(account: "b", status: 429, headers: [:])
        #expect(quota.blockedForSeconds(account: "b") == 60)
        // The next good answer without a refill time clears the block and the old refill time.
        quota.record(account: "a", status: 200, headers: ["ratelimit": #""perday";r=99"#])
        #expect(quota.snapshot(account: "a")?.refillSeconds == nil)
    }

    @Test func `survives a header with an absurd refill time`() {
        let quota = QuotaTracker(now: clock.now)
        quota.record(account: "a", status: 429, headers: ["ratelimit": #""perday";r=0;t=9223372036854775807"#])
        #expect(quota.blockedForSeconds(account: "a") == 7 * 86_400)
    }

    @Test func `drops the account seen longest ago when full`() {
        let quota = QuotaTracker(now: clock.now, maxEntries: 2)
        for account in ["a", "b", "c"] {
            quota.record(account: account, status: 200, headers: [:])
            clock.advance(seconds: 1)
        }
        #expect(quota.snapshot(account: "a") == nil)
        #expect(quota.snapshot(account: "c") != nil)
    }
}

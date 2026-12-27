import NIOConcurrencyHelpers
public import TadoKit

/// Counts attempts per client address in fixed windows. In memory only: a restart resets it.
public final class AttemptLimiter: Sendable {
    public enum Attempt: Equatable, Sendable {
        case passed, failed
        case blocked(retryAfter: Milliseconds)
    }

    private let limit: Int
    private let window: Milliseconds
    private let now: Clock
    private let counts: NIOLockedValueBox<ExpiringMap<Int>>

    public init(limit: Int, seconds: Int, now: @escaping Clock = systemClock, maxEntries: Int = 10_000) {
        self.limit = limit
        self.window = Milliseconds(seconds) * 1000
        self.now = now
        self.counts = NIOLockedValueBox(ExpiringMap(capacity: maxEntries))
    }

    /// How long `key` has to wait, or nil if it isn't blocked.
    public func retryAfter(_ key: String) -> Milliseconds? {
        let now = now()
        return counts.withLockedValue { blocked($0, key, now) }
    }

    /// Counts one attempt, or refuses it, answering how long to wait.
    public func take(_ key: String) -> Milliseconds? {
        let now = now()
        return counts.withLockedValue { counts in
            if let wait = blocked(counts, key, now) { return wait }
            count(&counts, key, now)
            return nil
        }
    }

    /// Runs `check` unless `key` is blocked, and counts it only if it fails. One step, so guesses sent
    /// all at once can't get past the limit before the first is counted.
    public func attempt(_ key: String, _ check: () -> Bool) -> Attempt {
        let now = now()
        return counts.withLockedValue { counts in
            if let wait = blocked(counts, key, now) { return .blocked(retryAfter: wait) }
            if check() { return .passed }
            count(&counts, key, now)
            return .failed
        }
    }

    public func recordFailure(_ key: String) {
        let now = now()
        counts.withLockedValue { count(&$0, key, now) }
    }

    private func blocked(_ counts: ExpiringMap<Int>, _ key: String, _ now: Milliseconds) -> Milliseconds? {
        counts.entry(key, at: now).flatMap { $0.value >= limit ? $0.until - now : nil }
    }

    private func count(_ counts: inout ExpiringMap<Int>, _ key: String, _ now: Milliseconds) {
        let current = counts.entry(key, at: now)
        counts.set(key, (current?.value ?? 0) + 1, until: current?.until ?? now + window, at: now)
    }
}

import Synchronization
public import TadoKit

/// Per-account tool call limits: a safety net against an agent stuck in a loop. tado's own daily
/// quota is tracked separately (`QuotaTracker`).
///
/// Fixed windows per account. A refused call isn't counted. Accounts are opaque hashes. In memory
/// only: a restart resets it.
public final class ToolCallLimiter: Sendable {
    public struct Window: Sendable, Hashable {
        /// Calls allowed inside one window.
        public let limit: Int
        public let seconds: Int

        public init(limit: Int, seconds: Int) {
            self.limit = limit
            self.seconds = seconds
        }
    }

    /// Why a call was refused: which limit it hit and when it may try again.
    struct Refusal: Error, Equatable {
        let window: Window
        let retryAfter: Milliseconds

        /// The tool error text. Says nothing was done, and when to try again.
        func message(tool: String) -> String {
            let per =
                switch window.seconds {
                case 60: "per minute"
                case 3600: "per hour"
                case 86_400: "per day"
                default: "per \(window.seconds) seconds"
                }
            let wait = max(1, (retryAfter + 999) / 1000)
            return "Rate limit reached: this account is allowed \(window.limit) tool calls \(per), so \(tool) "
                + "was not run. Try again in \(wait) seconds. If you are repeating the same call in a loop, "
                + "stop and check with the user instead."
        }
    }

    private struct Key: Hashable {
        let account: String
        let seconds: Int
    }

    private struct Counter {
        var count: Int
        let resetAt: Milliseconds
    }

    private let windows: [Window]
    private let now: Clock
    private let maxEntries: Int
    private let counters = Mutex<[Key: Counter]>([:])

    public init(windows: [Window], now: @escaping Clock = systemClock, maxEntries: Int = 10_000) {
        self.windows = windows
        self.now = now
        self.maxEntries = maxEntries
    }

    /// Count one call, or refuse it (counting nothing) when any window is full.
    func take(account: String) -> Refusal? {
        let now = now()
        return counters.withLock { counters in
            func current(_ window: Window) -> Counter? {
                counters[Key(account: account, seconds: window.seconds)].flatMap { $0.resetAt > now ? $0 : nil }
            }
            let refusals = windows.compactMap { window -> Refusal? in
                guard let counter = current(window), counter.count >= window.limit else { return nil }
                return Refusal(window: window, retryAfter: counter.resetAt - now)
            }
            if let longest = refusals.max(by: { $0.retryAfter < $1.retryAfter }) { return longest }

            if counters.count + windows.count > maxEntries { Self.sweep(&counters, now: now, keep: maxEntries / 2) }
            for window in windows {
                var counter = current(window) ?? Counter(count: 0, resetAt: now + Milliseconds(window.seconds) * 1000)
                counter.count += 1
                counters[Key(account: account, seconds: window.seconds)] = counter
            }
            return nil
        }
    }

    private static func sweep(_ counters: inout [Key: Counter], now: Milliseconds, keep: Int) {
        counters = counters.filter { $0.value.resetAt > now }
        guard counters.count > keep else { return }
        for old in counters.sorted(by: { $0.value.resetAt < $1.value.resetAt }).prefix(counters.count - keep) {
            counters[old.key] = nil
        }
    }
}

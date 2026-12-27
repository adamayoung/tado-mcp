import Synchronization

/// tado's daily API quota, as its response headers report it:
///
///     ratelimit-policy: "perday";q=20000;w=86400
///     ratelimit:        "perday";r=17833        (r = remaining, t = seconds until it refills)
///
/// The quota is per account (100 a day, or 20,000 with a tado subscription) and shared with every
/// other app on the account, so the remaining count can drop by more than our own calls.
public struct RateLimitHeaders: Sendable, Equatable {
    public var limit: Int?
    public var windowSeconds: Int?
    public var remaining: Int?
    public var refillSeconds: Int?

    /// - Parameter headers: Values by lower-cased name.
    public init(headers: [String: String]) {
        limit = Self.parameter("q", of: headers["ratelimit-policy"])
        windowSeconds = Self.parameter("w", of: headers["ratelimit-policy"])
        remaining = Self.parameter("r", of: headers["ratelimit"])
        refillSeconds = Self.parameter("t", of: headers["ratelimit"])
    }

    private static func parameter(_ name: String, of header: String?) -> Int? {
        for part in (header ?? "").split(separator: ";") {
            let part = part.drop { $0 == " " }
            guard part.hasPrefix("\(name)=") else { continue }
            let digits = part.dropFirst(name.count + 1).prefix { $0.isASCII && $0.isNumber }
            if let value = Int(digits) { return value }
        }
        return nil
    }
}

/// What we last learned about one account's quota.
public struct QuotaSnapshot: Sendable, Equatable {
    public internal(set) var limit: Int?
    public internal(set) var windowSeconds: Int?
    public internal(set) var remaining: Int?
    public internal(set) var refillSeconds: Int?
    /// When the headers were read.
    public internal(set) var observedAt: Milliseconds
    /// Set after a 429: no tado calls until then.
    public internal(set) var blockedUntil: Milliseconds?
    /// tado calls this server made for the account since it started.
    public internal(set) var callsSinceStart: Int
}

/// Per-account quota state, in memory. Keyed by an opaque account key (a hash, never the email).
/// A restart forgets it; until the next tado call the remaining count is unknown.
public final class QuotaTracker: Sendable {
    private let accounts = Mutex<[String: QuotaSnapshot]>([:])
    private let now: Clock
    private let maxEntries: Int

    public init(now: @escaping Clock = systemClock, maxEntries: Int = 100) {
        self.now = now
        self.maxEntries = maxEntries
    }

    /// Record one tado response for the account.
    public func record(account: String, status: Int, headers: [String: String]) {
        let parsed = RateLimitHeaders(headers: headers)
        let now = now()
        accounts.withLock { accounts in
            var next = accounts[account] ?? QuotaSnapshot(observedAt: now, callsSinceStart: 0)
            next.limit = parsed.limit ?? next.limit
            next.windowSeconds = parsed.windowSeconds ?? next.windowSeconds
            // Headers without a refill time mean the window isn't exhausted: drop a stale one.
            next.refillSeconds = parsed.refillSeconds ?? (parsed.remaining == nil ? next.refillSeconds : nil)
            next.remaining = parsed.remaining ?? next.remaining
            next.observedAt = now
            next.callsSinceStart += 1
            next.blockedUntil =
                status == 429 || parsed.remaining == 0
                ? now + Milliseconds(min(parsed.refillSeconds ?? 60, Self.maxBlockSeconds)) * 1000
                : nil
            if accounts[account] == nil, accounts.count >= maxEntries,
                let oldest = accounts.min(by: { $0.value.observedAt < $1.value.observedAt })
            {
                accounts[oldest.key] = nil
            }
            accounts[account] = next
        }
    }

    public func snapshot(account: String) -> QuotaSnapshot? {
        accounts.withLock { $0[account] }
    }

    /// Seconds until tado calls may resume, or 0 when they may go ahead.
    public func blockedForSeconds(account: String) -> Int {
        guard let until = snapshot(account: account)?.blockedUntil else { return 0 }
        return max(0, Int((until - now() + 999) / 1000))
    }

    /// The quota is daily. The cap also keeps a nonsense header from overflowing the arithmetic,
    /// which in Swift would stop the whole server.
    private static let maxBlockSeconds = 7 * 86_400
}

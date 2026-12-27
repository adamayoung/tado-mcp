/// What kind of tado data an entry holds. Each kind has a lifetime for the standard quota (100
/// calls a day) and a shorter one for a tado subscription (20,000 a day).
public enum CacheKind: String, Sendable, CaseIterable {
    /// Rooms and devices, battery and connection state.
    case topology
    /// Every room's temperature, humidity, target and heating power (one call).
    case roomState
    /// Home or away.
    case presence
    case weather
    case airComfort
    /// Mobile devices at home.
    case phones
    case hotWater
    /// One room's weekly schedule.
    case schedule
    /// One room's away temperature: changed by hand, rarely.
    case awaySettings
    /// The home's holiday period: changed by hand, rarely.
    case holidayMode
    /// Home features and flow temperature: changed rarely.
    case homeSettings
    case heatingTime
    /// Energy IQ tariffs and meter readings: change only when the user edits them.
    case energy
    /// Today or yesterday: still changing.
    case dayReportRecent
    /// Two or more days old: final.
    case dayReportPast

    /// A daily limit at or above this is a tado subscription (Auto-Assist).
    public static let subscriptionQuota = 20_000

    /// How long an entry stays fresh. An unknown daily limit counts as standard.
    public func lifetime(dailyLimit: Int?) -> Milliseconds {
        let minute: Milliseconds = 60_000
        let hour = 60 * minute
        let (standard, subscription): (Milliseconds, Milliseconds) =
            switch self {
            case .topology, .schedule, .awaySettings, .homeSettings, .energy: (24 * hour, 6 * hour)
            case .roomState, .presence, .hotWater: (15 * minute, 2 * minute)
            case .weather, .airComfort, .phones, .holidayMode, .heatingTime: (60 * minute, 15 * minute)
            case .dayReportRecent: (30 * minute, 15 * minute)
            case .dayReportPast: (30 * 24 * hour, 30 * 24 * hour)
            }
        return (dailyLimit ?? 0) >= Self.subscriptionQuota ? subscription : standard
    }
}

public struct Cached<Value: Sendable>: Sendable {
    public let value: Value
    /// When the value was fetched from tado.
    public let asOf: Milliseconds
    /// True when no tado call was made for this answer.
    public let fromCache: Bool
    /// True when the value is past its lifetime but tado couldn't be asked (quota used up).
    public let stale: Bool
}

/// In-memory cache of tado answers, so most questions cost no tado calls. Holds tado data only,
/// never tokens. Concurrent requests for the same entry share one tado call. When tado's quota is
/// used up, an expired entry is served (marked stale) rather than failing.
public actor TadoCache {
    private struct Key: Hashable {
        /// Opaque account key (a hash). Entries never cross accounts.
        let account: String
        let kind: CacheKind
        let name: String
    }

    private struct Entry {
        let value: any Sendable
        let at: Milliseconds
        let order: Int
    }

    /// A load in progress. Whoever resumes first stores the answer and takes the flight out.
    private final class Flight {
        let task: Task<any Sendable, any Error>
        var finishedAt: Milliseconds?

        init(task: Task<any Sendable, any Error>) {
            self.task = task
        }
    }

    private var entries: [Key: Entry] = [:]
    private var flights: [Key: Flight] = [:]
    private var stored = 0
    private let now: Clock
    private let maxEntries: Int

    public init(now: @escaping Clock = systemClock, maxEntries: Int = 1000) {
        self.now = now
        self.maxEntries = maxEntries
    }

    /// - Parameters:
    ///   - key: Identifies the data within the account, e.g. `rooms:1234`. Ids only, never tokens.
    ///   - dailyLimit: The account's daily limit as tado last reported it.
    ///   - maxAge: Treat an entry older than this as expired, even within its lifetime (e.g. a
    ///     write that needs the current state for its undo). When the quota is used up the entry is
    ///     still served stale.
    public func get<Value: Sendable>(
        account: String, kind: CacheKind, key: String, dailyLimit: Int?, maxAge: Milliseconds? = nil,
        load: @escaping @Sendable () async throws -> Value
    ) async throws -> Cached<Value> {
        let key = Key(account: account, kind: kind, name: key)
        let lifetime = min(kind.lifetime(dailyLimit: dailyLimit), maxAge ?? .max)
        let entry = entries[key]
        if let entry, now() - entry.at < lifetime, let value = entry.value as? Value {
            return Cached(value: value, asOf: entry.at, fromCache: true, stale: false)
        }

        // Record the flight before the first await: the actor is re-entrant, and a second caller
        // arriving during it must join this load, not start its own.
        let flight: Flight
        if let running = flights[key] {
            flight = running
        } else {
            // Unstructured on purpose: one caller going away must not cancel the others' load.
            flight = Flight(task: Task { try await load() })
            flights[key] = flight
        }

        do {
            let loaded = try await flight.task.value
            let at = finish(flight, key: key, value: loaded)
            guard let value = loaded as? Value else {
                throw TadoError.upstream("Two kinds of data share a cache key")
            }
            return Cached(value: value, asOf: at, fromCache: false, stale: false)
        } catch {
            if flights[key] === flight { flights[key] = nil }
            if case .rateLimited = error as? TadoError, let entry, let value = entry.value as? Value {
                return Cached(value: value, asOf: entry.at, fromCache: true, stale: true)
            }
            throw error
        }
    }

    /// Forget entries for an account, e.g. after a write changes them. A load already in flight is
    /// forgotten too: it still answers the callers waiting for it, but as it may predate the write
    /// it can't land in the cache after it.
    public func invalidate(account: String, kind: CacheKind, key: String? = nil) {
        func matches(_ candidate: Key) -> Bool {
            candidate.account == account && candidate.kind == kind && (key == nil || candidate.name == key)
        }
        entries = entries.filter { !matches($0.key) }
        flights = flights.filter { !matches($0.key) }
    }

    /// Stores a finished load once, unless it was forgotten meanwhile. Answers when it finished.
    private func finish(_ flight: Flight, key: Key, value: any Sendable) -> Milliseconds {
        let at = flight.finishedAt ?? now()
        flight.finishedAt = at
        guard flights[key] === flight else { return at }
        flights[key] = nil
        if entries[key] == nil, entries.count >= maxEntries,
            let oldest = entries.min(by: { $0.value.order < $1.value.order })
        {
            entries[oldest.key] = nil
        }
        stored += 1
        entries[key] = Entry(value: value, at: at, order: stored)
        return at
    }
}

import NIOConcurrencyHelpers
import TadoKit

/// Remembers the ids of redeemed authorization codes until they expire, so each works once.
///
/// Holds random ids and times only. It's in memory, so a code (60 s) used just before a restart could
/// be redeemed once more after it: the trade-off for having no database.
final class UsedCodes: Sendable {
    private let now: Clock
    private let used = NIOLockedValueBox(ExpiringMap<Void>(capacity: 50_000))

    init(now: @escaping Clock) {
        self.now = now
    }

    /// Marks `id` used. False if it already was.
    func consume(_ id: String, until: Milliseconds) -> Bool {
        let now = now()
        return used.withLockedValue { used in
            guard used.entry(id, at: now) == nil else { return false }
            used.set(id, (), until: until, at: now)
            return true
        }
    }
}

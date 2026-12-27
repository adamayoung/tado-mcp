import TadoKit

/// Entries that lapse at a set time, in bounded memory: full of live ones, it drops those closest to
/// lapsing. Not safe to share by itself; keep it behind a lock.
struct ExpiringMap<Value> {
    private var entries: [String: (value: Value, until: Milliseconds)] = [:]
    private let capacity: Int

    init(capacity: Int) {
        self.capacity = capacity
    }

    func entry(_ key: String, at now: Milliseconds) -> (value: Value, until: Milliseconds)? {
        entries[key].flatMap { $0.until > now ? $0 : nil }
    }

    mutating func set(_ key: String, _ value: Value, until: Milliseconds, at now: Milliseconds) {
        if entries.count >= capacity, entries[key] == nil { makeRoom(at: now) }
        entries[key] = (value, until)
    }

    mutating func remove(_ key: String) {
        entries[key] = nil
    }

    mutating func removeLapsed(at now: Milliseconds) {
        entries = entries.filter { $0.value.until > now }
    }

    private mutating func makeRoom(at now: Milliseconds) {
        removeLapsed(at: now)
        // Down to half, so a flood of keys doesn't sort the map on every call.
        let excess = entries.count - capacity / 2
        guard entries.count >= capacity, excess > 0 else { return }
        for old in entries.sorted(by: { $0.value.until < $1.value.until }).prefix(excess) { entries[old.key] = nil }
    }
}

extension ExpiringMap: Sendable where Value: Sendable {}

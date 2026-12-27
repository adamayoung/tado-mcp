import NIOConcurrencyHelpers
import TadoKit

/// Does each piece of work once, however many ask for it at the same time, and for a while after
/// gives its result to anyone who asks again.
///
/// Two things here can only be done once: tado revokes a refresh token when it's used, and gives the
/// tokens for a device code a single time. A second attempt ends the user's sign-in, so finding work
/// and starting it must be one step. That's why this is a lock and not an actor: an actor lets other
/// calls in at every `await`, and the compiler refuses an `await` inside `withLockedValue`.
///
/// NIO's lock rather than `Mutex`, here and for the rest of the sign-in state, because on Linux the
/// thread sanitizer can't see inside `Mutex` and reports correct code as a race.
final class SharedWork<Value: Sendable>: Sendable {
    private struct Entry {
        let id: Int
        let task: Task<Value, Never>
    }

    private struct State {
        var entries: ExpiringMap<Entry>
        var lastID = 0
    }

    private let keepFor: Milliseconds
    private let isFinal: @Sendable (Value) -> Bool
    private let now: Clock
    private let state = NIOLockedValueBox(State(entries: ExpiringMap(capacity: 50_000)))

    /// - Parameters:
    ///   - keepFor: How long after starting a result is given again.
    ///   - isFinal: Whether a result is worth keeping. If not, the next to ask tries again.
    init(keepFor: Milliseconds, now: @escaping Clock, isFinal: @escaping @Sendable (Value) -> Bool) {
        self.keepFor = keepFor
        self.now = now
        self.isFinal = isFinal
    }

    /// The result, and whether this call only joined work another had started.
    ///
    /// The work runs in a task of its own, so it finishes even if whoever asked has gone away: once
    /// tado has been asked, its answer mustn't be lost.
    func result(for key: String, _ work: @escaping @Sendable () async -> Value) async -> (value: Value, isRepeat: Bool)
    {
        let now = now()
        let (task, isRepeat) = state.withLockedValue { state in
            state.entries.removeLapsed(at: now)
            if let started = state.entries.entry(key, at: now) { return (started.value.task, true) }
            state.lastID += 1
            let id = state.lastID
            let task = Task {
                let value = await work()
                // Before anyone sees the value, so whoever retries because of it starts afresh.
                if !self.isFinal(value) { self.forget(key, id) }
                return value
            }
            state.entries.set(key, Entry(id: id, task: task), until: now + keepFor, at: now)
            return (task, false)
        }
        return (await task.value, isRepeat)
    }

    private func forget(_ key: String, _ id: Int) {
        let now = now()
        state.withLockedValue { state in
            if state.entries.entry(key, at: now)?.value.id == id { state.entries.remove(key) }
        }
    }
}

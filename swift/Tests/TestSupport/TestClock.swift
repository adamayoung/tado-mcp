import Synchronization
public import TadoKit

/// A clock tests move by hand.
public final class TestClock: Sendable {
    private let time: Mutex<Milliseconds>

    public init(_ time: Milliseconds = 1_000_000) {
        self.time = Mutex(time)
    }

    public var now: Clock { { self.time.withLock { $0 } } }

    public func advance(minutes: Milliseconds = 0, seconds: Milliseconds = 0) {
        time.withLock { $0 += (minutes * 60 + seconds) * 1000 }
    }
}

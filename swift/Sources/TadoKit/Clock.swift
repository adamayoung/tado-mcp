import Foundation

/// Milliseconds since the Unix epoch: whole numbers, so times survive a round trip exactly.
public typealias Milliseconds = Int64

/// The current time. Injected, so tests can move it.
public typealias Clock = @Sendable () -> Milliseconds

public let systemClock: Clock = { Milliseconds(Date().timeIntervalSince1970 * 1000) }

/// `2026-12-09T12:00:00.000Z`, as JavaScript's `toISOString()` writes it.
public func isoTimestamp(_ time: Milliseconds) -> String {
    let (seconds, millis) = time.quotientAndRemainder(dividingBy: 1000)
    let date = Date(timeIntervalSince1970: TimeInterval(seconds))
    let whole = date.formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false))
    let fraction = String(millis + 1000).dropFirst()
    return "\(whole).\(fraction)Z"
}

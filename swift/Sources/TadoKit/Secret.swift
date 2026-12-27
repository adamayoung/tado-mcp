/// A token, email or passphrase that never prints itself.
///
/// Swift's string interpolation and `dump` show every stored property by reflection, private ones
/// too, so a bare `String` in a struct is one careless log line away from leaking. This has no
/// `Encodable` conformance on purpose; read `value` only where the secret is used.
public struct Secret<Value: Sendable>: Sendable {
    public let value: Value

    public init(_ value: Value) {
        self.value = value
    }
}

extension Secret: Equatable where Value: Equatable {}

extension Secret: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public var description: String { "[REDACTED]" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: []) }
}

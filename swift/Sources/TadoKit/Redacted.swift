/// A type whose contents are secret, so printing, describing or reflecting on it shows only its name.
///
/// Swift's string interpolation and `dump` print every stored property, private ones too. Adopt this
/// on anything with a token, code or email inside that isn't already wrapped in `Secret`.
public protocol Redacted: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {}

extension Redacted {
    public var description: String { "\(Self.self)([REDACTED])" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: []) }
}

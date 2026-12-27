public import Logging
import Synchronization

/// Collects everything logged, as flat text, so tests can look for what must not be there.
public final class CapturedLogs: Sendable {
    private let captured = Mutex<[String]>([])

    public init() {}

    public var lines: [String] { captured.withLock { $0 } }

    public func append(_ line: String) {
        captured.withLock { $0.append(line) }
    }

    public var logger: Logger {
        Logger(label: "test") { _ in Handler(logs: self) }
    }

    /// Lines that hold something no log may ever contain: the account's email, tado's tokens and codes,
    /// or anything in `extra`.
    public func leaks(_ extra: [String] = []) -> [String] {
        lines.filter { line in
            ([FakeTado.email, "tado-access-", "tado-refresh-", "device-code-", "ABC123"] + extra).contains {
                line.contains($0)
            }
        }
    }

    private struct Handler: LogHandler {
        let logs: CapturedLogs
        var logLevel = Logger.Level.trace
        var metadata: Logger.Metadata = [:]

        subscript(metadataKey key: String) -> Logger.Metadata.Value? {
            get { metadata[key] }
            set { metadata[key] = newValue }
        }

        func log(event: LogEvent) {
            let fields = metadata.merging(event.metadata ?? [:]) { $1 }.sorted { $0.key < $1.key }
            let text = fields.map { "\($0.key)=\($0.value)" }.joined(separator: " ")
            logs.append("\(event.level) \(event.message) \(text)")
        }
    }
}

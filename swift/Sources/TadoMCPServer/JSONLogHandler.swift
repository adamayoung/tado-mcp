import Foundation
public import Logging
import TadoKit

/// Writes each log line as one JSON object: `time`, `level`, `msg`, then the fields by name. App
/// Service sends stdout to Log Analytics, where saved queries read these names.
///
/// Numbers, booleans and `JSON` values passed as `.stringConvertible` stay what they are.
public struct JSONLogHandler: LogHandler {
    public typealias Sink = @Sendable (String) -> Void

    public var logLevel: Logger.Level
    public var metadata: Logger.Metadata = [:]
    private let sink: Sink

    public init(level: Logger.Level, sink: @escaping Sink = JSONLogHandler.standardOutput) {
        self.logLevel = level
        self.sink = sink
    }

    /// Unbuffered, so the lines before a crash aren't lost with the process.
    public static let standardOutput: Sink = { line in
        try? FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8))
    }

    /// A logger at the configured level.
    public static func logger(_ level: Config.LogLevel, sink: @escaping Sink = standardOutput) -> Logger {
        let threshold: Logger.Level
        switch level {
        case .debug: threshold = .debug
        case .info: threshold = .info
        case .warn: threshold = .warning
        case .error: threshold = .error
        case .silent: return Logger(label: "tado-mcp") { _ in SwiftLogNoOpLogHandler() }
        }
        return Logger(label: "tado-mcp") { _ in JSONLogHandler(level: threshold, sink: sink) }
    }

    public subscript(metadataKey key: String) -> Logger.Metadata.Value? {
        get { metadata[key] }
        set { metadata[key] = newValue }
    }

    public func log(event: LogEvent) {
        var line: [JSON.Member] = [
            .init("time", .string(isoTimestamp(systemClock()))),
            .init("level", .string(Self.name(event.level))),
            .init("msg", .string("\(event.message)")),
        ]
        let fields = metadata.merging(event.metadata ?? [:]) { $1 }
        for (key, value) in fields.sorted(by: { $0.key < $1.key }) {
            line.append(.init(key, Self.json(value)))
        }
        sink(JSON.object(line).text())
    }

    private static func name(_ level: Logger.Level) -> String {
        switch level {
        case .trace, .debug: "debug"
        case .info, .notice: "info"
        case .warning: "warn"
        case .error, .critical: "error"
        }
    }

    private static func json(_ value: Logger.Metadata.Value) -> JSON {
        switch value {
        case .string(let text): .string(text)
        case .stringConvertible(let json as JSON): json
        case .stringConvertible(let number as any BinaryInteger): .int(Int(clamping: number))
        case .stringConvertible(let number as Double): .double(number)
        case .stringConvertible(let flag as Bool): .bool(flag)
        case .stringConvertible(let other): .string(other.description)
        case .array(let items): .array(items.map(json))
        case .dictionary(let fields):
            .object(fields.sorted { $0.key < $1.key }.map { .init($0.key, json($0.value)) })
        }
    }
}

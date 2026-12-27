import Logging
public import TadoKit

/// Which OAuth client made a call.
public struct CallerClient: Sendable {
    /// Short fingerprint of the sealed client id.
    public let id: String
    /// The name the client registered with, e.g. "Claude".
    public let name: String?

    public init(id: String, name: String?) {
        self.id = id
        self.name = name
    }
}

/// Why a tool call failed, coarsely. Never the upstream message itself.
enum ErrorClass: String {
    case auth, forbidden, invalid, upstream, quota, `internal`
    case notFound = "not_found"
    case rateLimited = "rate_limited"
}

/// Flat, non-identifying facts about a call. See `ToolOutput.json`.
public typealias AuditDetails = KeyValuePairs<String, JSON>

/// One audit line per tool call: a JSON log line with `msg: "audit"`, which App Service sends to
/// Log Analytics. The email isn't included: it's personal data.
func auditToolCall(
    _ logger: Logger, tool: String, errorClass: ErrorClass?, elapsed: Duration, client: CallerClient?,
    details: AuditDetails
) {
    var caller: [JSON.Member] = [.init("auth", client == nil ? "unknown" : "oauth")]
    if let client {
        caller.append(.init("id", .string(client.id)))
        if let name = client.name { caller.append(.init("name", .string(name))) }
    }
    let facts = details.map { fact -> JSON.Member in
        if case .string(let text) = fact.value { return .init(fact.key, .string(shortened(text))) }
        return .init(fact.key, fact.value)
    }
    var fields: Logger.Metadata = [
        "audit": "tool_call",
        "tool": .string(tool),
        "outcome": .string(errorClass == nil ? "ok" : "error"),
        "ms": .stringConvertible(elapsed.wholeMilliseconds),
        "client": .stringConvertible(JSON.object(caller)),
        "details": .stringConvertible(JSON.object(facts)),
    ]
    if let errorClass { fields["errorClass"] = .string(errorClass.rawValue) }
    logger.info("audit", metadata: fields)
}

private func shortened(_ text: String) -> String {
    let oneLine = text.split(whereSeparator: \.isNewline).joined(separator: " ")
    return oneLine.count <= 80 ? oneLine : oneLine.prefix(79) + "…"
}

extension Duration {
    public var wholeMilliseconds: Int {
        Int(components.seconds) * 1000 + Int(components.attoseconds / 1_000_000_000_000_000)
    }
}

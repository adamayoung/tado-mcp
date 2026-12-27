import Foundation
public import MCP
public import TadoKit

/// One MCP tool: what clients see, and what runs.
///
/// Names are task-shaped and never say tado; reads start `get_` or `list_`.
public struct TadoTool: Sendable {
    public let name: String
    public let title: String
    public let description: String
    public let input: InputSchema
    public let effect: ToolEffect
    let run: @Sendable ([String: Value], ToolContext) async throws -> ToolOutput

    /// - Parameter arguments: Decoded from the call once it has passed `input`, so the handler
    ///   sees typed values within their bounds.
    public init<Arguments: Decodable & Sendable>(
        name: String, title: String, description: String, input: InputSchema, effect: ToolEffect,
        arguments: Arguments.Type,
        run: @escaping @Sendable (Arguments, ToolContext) async throws -> ToolOutput
    ) {
        self.init(name: name, title: title, description: description, input: input, effect: effect) { raw, context in
            try await run(Value.object(raw).decoded(as: arguments), context)
        }
    }

    /// A tool without arguments.
    public init(
        name: String, title: String, description: String, effect: ToolEffect,
        run: @escaping @Sendable (ToolContext) async throws -> ToolOutput
    ) {
        self.init(name: name, title: title, description: description, input: InputSchema(), effect: effect) {
            try await run($1)
        }
    }

    private init(
        name: String, title: String, description: String, input: InputSchema, effect: ToolEffect,
        raw: @escaping @Sendable ([String: Value], ToolContext) async throws -> ToolOutput
    ) {
        self.name = name
        self.title = title
        self.description = description
        self.input = input
        self.effect = effect
        self.run = raw
    }

    /// The definition `tools/list` answers.
    public var definition: Tool {
        Tool(
            name: name, description: description, inputSchema: input.value, title: title,
            annotations: effect.annotations)
    }
}

/// What a tool does to the home, which decides its annotations and how failures are worded.
public enum ToolEffect: Sendable, CaseIterable {
    /// Changes nothing in tado.
    case read
    /// Easy to undo: a manual setting that ends by itself, or a resume. Repeating it sets the same
    /// state again.
    case write
    /// Adds an entry, undone by deleting it. Not idempotent: a repeat adds a second entry.
    case add
    /// Harder to undo: replaces a schedule, turns every room off, deletes an entry.
    case destructive

    var annotations: Tool.Annotations {
        let destructive = self == .destructive
        return [
            .readOnly(self == .read), .destructive(destructive), .idempotent(self != .add), .openWorld,
        ]
    }

    var isWrite: Bool { self != .read }
}

/// What a tool answers: JSON for the client, and facts about the call for the audit log.
public struct ToolOutput: Sendable {
    let answer: JSON
    let details: AuditDetails

    /// - Parameter details: Flat, non-identifying facts: counts, a range in days, tado calls spent.
    ///   Never ids, temperatures, presence, exact dates, emails or tokens.
    public static func json(_ answer: JSON, details: AuditDetails = [:]) -> ToolOutput {
        ToolOutput(answer: answer, details: details)
    }
}

extension Value {
    func decoded<Decoded: Decodable>(as type: Decoded.Type) throws -> Decoded {
        try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
    }

    init(_ json: JSON) {
        switch json {
        case .null: self = .null
        case .bool(let value): self = .bool(value)
        case .int(let value): self = .int(value)
        case .double(let value): self = Int(exactly: value).map(Value.int) ?? .double(value)
        case .string(let value): self = .string(value)
        case .array(let items): self = .array(items.map(Value.init))
        case .object(let members):
            self = .object(Dictionary(members.map { ($0.key, Value($0.value)) }, uniquingKeysWith: { $1 }))
        }
    }
}

import Foundation
import Logging
import MCP
import TadoKit
import TadoTools

/// The MCP side: one server and transport for the whole process, serving both the 2025 protocol
/// versions and 2026-07-28, as JSON and without sessions.
///
/// Shared by every request, so it holds nothing about a caller. Each tool call works out its caller
/// again from its own HTTP request.
struct MCPServer: Sendable {
    /// Carries our request id to the tool call's log lines. Set here, whatever the client sent.
    static let requestIDHeader = "X-Tado-MCP-Request-Id"

    static let instructions =
        "Access to the caller's tado X smart heating: homes, rooms, temperatures, Energy IQ tariffs "
        + "and meter readings, and the tado API quota. Start with list_homes to get homeIds. "
        + "Temperatures are in degrees Celsius and times are ISO 8601. tado limits each account's API "
        + "calls per day, so answers may come from a short-lived cache; each result says how fresh it "
        + "is. get_api_usage shows the quota left."

    private let transport: StatelessHTTPServerTransport
    private let server: Server

    /// - Parameter caller: The caller an HTTP request's own token names, or nil.
    init(
        registry: ToolRegistry, caller: @escaping @Sendable (MCP.HTTPRequest) -> ToolRegistry.Caller?
    ) async throws {
        // No logger for either: the SDK's messages can quote headers and arguments.
        transport = StatelessHTTPServerTransport(validators: [
            AcceptHeaderValidator(mode: .requiresJSON), ContentTypeValidator(), ProtocolVersionValidator(),
        ])
        server = Server(
            info: Implementation(name: ServerInfo.name, version: ServerInfo.version),
            instructions: Self.instructions,
            // The tools only change with a deploy.
            capabilities: [.tools(listChanged: false)])

        let definitions = registry.tools.map(\.definition)
        await server.setHandler(for: ListTools.self) { _, _ in .init(tools: definitions) }
        await server.setHandler(for: CallTool.self) { call, context in
            guard let request = context.httpRequest, let caller = caller(request) else {
                throw MCPError.invalidRequest("Authentication required")
            }
            return try await registry.call(call.name, arguments: call.arguments ?? [:], caller: caller)
        }
        // Nothing will ever be sent on a subscription, so end it at once rather than hold a stream
        // open past the access token's life.
        await server.setHandler(for: OpenSubscriptionStream.self) { _, context in
            var meta = Metadata()
            meta.subscriptionID = context.requestID
            try await context.notify(
                SubscriptionsAcknowledgedNotification.message(.init(notifications: []), meta: meta))
            return .init(meta: meta)
        }
        try await server.start(transport: transport)
    }

    func handle(_ request: MCP.HTTPRequest) async -> MCP.HTTPResponse {
        await transport.handleRequest(request)
    }
}

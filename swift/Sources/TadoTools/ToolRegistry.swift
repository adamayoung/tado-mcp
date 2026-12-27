public import Logging
public import MCP
public import TadoKit

/// Runs every tool call the same way: check the arguments, count the call against the account's
/// limits, run the tool, word any failure, and write one audit line.
public struct ToolRegistry: Sendable {
    /// Who is calling, worked out again for each call from its own HTTP request. The MCP server is
    /// shared by every request, so a session must never be stored on it.
    public struct Caller: Sendable {
        public let session: TadoSession
        public let client: CallerClient?
        public let requestID: String

        public init(session: TadoSession, client: CallerClient?, requestID: String) {
            self.session = session
            self.client = client
            self.requestID = requestID
        }
    }

    public let tools: [TadoTool]
    private let byName: [String: TadoTool]
    private let transport: any TadoTransport
    private let cache: TadoCache
    private let quota: QuotaTracker
    private let limiter: ToolCallLimiter?
    private let logger: Logger

    public init(
        tools: [TadoTool] = TadoTool.all, transport: any TadoTransport, cache: TadoCache, quota: QuotaTracker,
        limiter: ToolCallLimiter?, logger: Logger
    ) {
        self.tools = tools
        self.byName = Dictionary(tools.map { ($0.name, $0) }, uniquingKeysWith: { $1 })
        self.transport = transport
        self.cache = cache
        self.quota = quota
        self.limiter = limiter
        self.logger = logger
    }

    /// Bad arguments are answered before the call is counted or audited. An unknown tool is a
    /// protocol error.
    public func call(_ name: String, arguments: [String: Value], caller: Caller) async throws -> CallTool.Result {
        guard let tool = byName[name] else {
            // The name isn't echoed: it's the client's text.
            throw MCPError.invalidParams("Unknown tool")
        }
        if let problem = tool.input.problem(with: arguments) {
            return .failure("Invalid arguments for \(name): \(problem).")
        }

        var logger = logger
        logger[metadataKey: "requestId"] = .string(caller.requestID)
        let started = ContinuousClock.now
        let account = caller.session.accountKey

        func audit(_ errorClass: ErrorClass?, _ details: AuditDetails = [:]) {
            auditToolCall(
                logger, tool: name, errorClass: errorClass, elapsed: .now - started, client: caller.client,
                details: details)
        }

        if let refusal = limiter?.take(account: account) {
            logger.warning(
                "tool call rate limited",
                metadata: [
                    "tool": .string(name), "limit": .stringConvertible(refusal.window.limit),
                    "windowSeconds": .stringConvertible(refusal.window.seconds),
                ])
            audit(.rateLimited)
            return .failure(refusal.message(tool: name))
        }

        let context = ToolContext(
            session: caller.session,
            tado: TadoAPI(transport: transport, session: caller.session, quota: quota, logger: logger),
            cache: cache, quota: quota, logger: logger)
        do {
            let output = try await tool.run(arguments, context)
            audit(nil, output.details)
            return CallTool.Result(
                content: [.text(output.answer.text(pretty: true))], structuredContent: Value(output.answer))
        } catch {
            let failure = ToolFailure(error, write: tool.effect.isWrite)
            if failure.isUnexpected {
                // Only the type: an error's text can quote ids or tado's answer.
                logger.error(
                    "tool failed", metadata: ["tool": .string(name), "error": .string("\(type(of: error))")])
            }
            audit(failure.errorClass)
            return .failure(failure.message)
        }
    }
}

extension CallTool.Result {
    /// A tool-level error the model can see and react to (not a protocol error).
    static func failure(_ message: String) -> Self {
        CallTool.Result(content: [.text(message)], isError: true)
    }
}

/// Words a failed call. Messages are ours, never tado's own text, and say what the user can do.
struct ToolFailure {
    let message: String
    let errorClass: ErrorClass
    var isUnexpected: Bool { errorClass == .upstream || errorClass == .internal }

    init(_ error: any Error, write: Bool) {
        switch error as? TadoError {
        case .auth:
            errorClass = .auth
            message =
                "tado refused the saved sign-in. Ask the user to reconnect this server and approve "
                + "the sign-in in tado again."
        case .forbidden:
            errorClass = .forbidden
            message = "tado refused access to this. It may need a tado subscription (Auto-Assist)."
        case .notFound:
            errorClass = .notFound
            message =
                "tado has no such home, room or device. Call list_homes for homeIds and list_rooms "
                + "for roomIds and device serial numbers."
        case .rateLimited(_, dailyQuota: false):
            errorClass = .quota
            message =
                "tado is asking for fewer calls to this service right now. Try again later"
                + (write ? "; nothing was changed." : ".")
        case .rateLimited(let retryAfter, _):
            errorClass = .quota
            let seconds = retryAfter ?? 0
            let wait = seconds > 0 ? "in about \((seconds + 59) / 60) minutes" : "later"
            message =
                "The tado API quota for today is used up. It refills \(wait); get_api_usage shows the details."
        case .invalid(let reason):
            // Our own messages (e.g. "pass homeId"), never tado's text.
            errorClass = .invalid
            message = reason
        case .rejected:
            errorClass = .invalid
            message =
                write
                ? "tado refused this change. It may not apply right now (for example, nothing to "
                    + "resume, or a feature this home lacks); check the current state and try again."
                : "tado refused this request. Check the ids and arguments."
        case .upstream, nil:
            errorClass = error is TadoError ? .upstream : .internal
            message =
                write
                ? "Could not reach tado, so the change may or may not have been made. Check the current "
                    + "state before trying again."
                : "Could not reach tado. Try again in a minute."
        }
    }
}

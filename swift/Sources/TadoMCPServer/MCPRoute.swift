import Foundation
import HTTPTypes
import Hummingbird
import Logging
import MCP
import NIOCore
import NIOFoundationCompat
import TadoKit
import TadoOAuth
import TadoTools

/// `POST /mcp`: checks the host and the bearer token, then hands the request to the MCP server.
struct MCPRoute: Sendable {
    private static let maxBodyBytes = 1024 * 1024

    let config: Config
    let tokens: AccessTokens
    let mcp: MCPServer
    let logger: Logger

    func add(to router: Router<ServerRequestContext>) {
        router.post("/mcp") { request, context in
            try await self.post(request, context)
        }
        // No standalone stream to GET and no session to DELETE.
        for method in [HTTPTypes.HTTPRequest.Method.get, .delete, .put, .patch, .head, .options] {
            router.on("/mcp", method: method) { request, _ in
                refusedHost(request)
                    ?? .rpcError(.methodNotAllowed, code: -32000, "Method not allowed", headers: [.allow: "POST"])
            }
        }
    }

    private func post(_ request: Request, _ context: ServerRequestContext) async throws -> Response {
        if let refusal = refusedHost(request) { return refusal }
        // Before the body is read, so unauthenticated requests cost almost nothing.
        if let refusal = refusedCaller(request, context) { return refusal }

        let requestID = UUID().uuidString.lowercased()
        guard Self.isValidHost(request.head.authority) else {
            logger.warning("mcp request unreadable", metadata: ["requestId": .string(requestID)])
            return .rpcError(.badRequest, code: -32600, "Bad request")
        }
        let body: ByteBuffer
        do {
            body = try await request.body.collect(upTo: Self.maxBodyBytes)
        } catch is NIOTooManyBytesError {
            return .rpcError(.contentTooLarge, code: -32700, "Request too large")
        }

        var fields = request.headers.filter { $0.name.rawName.lowercased() != MCPServer.requestIDHeader.lowercased() }
            .map { (name: $0.name.rawName, value: $0.value) }
        fields.append((MCPServer.requestIDHeader, requestID))
        // Hummingbird doesn't cancel this when the client goes away, and that's wanted: a write that
        // has been sent to tado should finish, be audited, and forget what it changed.
        let answer = await mcp.handle(
            MCP.HTTPRequest(method: "POST", headerFields: fields, body: Data(buffer: body), path: "/mcp"))
        if answer.statusCode >= 400 { logRefusal(answer, requestID) }
        return Response(answer)
    }

    /// The MCP library's messages can quote headers and arguments, so log only the code.
    private func logRefusal(_ answer: MCP.HTTPResponse, _ requestID: String) {
        struct Refusal: Decodable {
            struct Detail: Decodable { let code: Int }
            let error: Detail
        }
        var fields: Logger.Metadata = [
            "requestId": .string(requestID), "status": .stringConvertible(answer.statusCode),
        ]
        if let body = answer.bodyData, let refusal = try? JSONDecoder().decode(Refusal.self, from: body) {
            fields["code"] = .stringConvertible(refusal.error.code)
        }
        logger.warning("mcp request refused", metadata: fields)
    }

    // MARK: Who may call

    /// DNS rebinding protection: the Host header must name this server. Ports don't matter.
    private func refusedHost(_ request: Request) -> Response? {
        guard !config.allowedHosts.isEmpty else { return nil }
        let host = request.head.authority.map(Self.hostname)?.lowercased()
        if let host, config.allowedHosts.contains(where: { $0.lowercased() == host }) { return nil }
        return .rpcError(.forbidden, code: -32000, "Invalid Host header")
    }

    private func refusedCaller(_ request: Request, _ context: ServerRequestContext) -> Response? {
        guard let token = Self.bearerToken(request.headers[.authorization]) else { return challenge() }
        // Tokens are sealed with the server key, so there's nothing to guess and no per-IP limit to
        // apply (all claude.ai traffic shares Anthropic's IPs).
        let ip = Logger.MetadataValue.string(
            ClientAddress.withoutPort(request.clientAddress(context, trust: config.trustProxy)))
        guard let caller = tokens.caller(for: token) else {
            logger.info("auth rejected", metadata: ["ip": ip, "reason": "invalid_token"])
            return challenge(error: "invalid_token")
        }
        guard config.allows(caller.session) else {
            logger.info("audit", metadata: ["audit": "auth", "event": "not_allowed", "ip": ip])
            return .rpcError(.forbidden, code: -32003, "This account is not allowed on this server")
        }
        return nil
    }

    private func challenge(error: String? = nil) -> Response {
        let detail = error.map { "error=\"\($0)\", " } ?? ""
        let metadata = "\(config.oauth.publicOrigin)/.well-known/oauth-protected-resource/mcp"
        return .rpcError(
            .unauthorized, code: -32001, "Authentication required",
            headers: [.wwwAuthenticate: "Bearer \(detail)resource_metadata=\"\(metadata)\""])
    }

    /// Who an MCP request that got past `post` is from.
    static func caller(
        _ request: MCP.HTTPRequest, tokens: AccessTokens, config: Config
    ) -> ToolRegistry.Caller? {
        guard let token = bearerToken(request.value(forHeader: HTTPHeaderName.authorization)),
            let caller = tokens.caller(for: token), config.allows(caller.session)
        else { return nil }
        return ToolRegistry.Caller(
            session: caller.session,
            client: CallerClient(id: caller.clientID, name: caller.clientName),
            requestID: request.value(forHeader: MCPServer.requestIDHeader) ?? "")
    }

    static func bearerToken(_ header: String?) -> String? {
        let parts = (header ?? "").split(whereSeparator: { $0 == " " || $0 == "\t" })
        guard parts.count == 2, parts[0].lowercased() == "bearer" else { return nil }
        return String(parts[1])
    }

    // MARK: Hosts

    static func hostname(_ authority: String) -> String {
        guard let colon = authority.lastIndex(of: ":"), !authority.hasSuffix("]") else { return authority }
        return String(authority[..<colon])
    }

    /// A name or address with an optional port, and nothing else.
    static func isValidHost(_ authority: String?) -> Bool {
        guard let authority, !authority.isEmpty else { return false }
        let host = hostname(authority)
        if host != authority {
            guard let port = Int(authority.dropFirst(host.count + 1)), (0...65_535).contains(port) else { return false }
        }
        let isIPv6 = host.hasPrefix("[") && host.hasSuffix("]")
        let name = isIPv6 ? host.filter { !"[]:".contains($0) } : host
        return !name.isEmpty
            && name.utf8.allSatisfy { byte in
                switch byte {
                case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
                    UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "."), UInt8(ascii: "-"), UInt8(ascii: "_"):
                    true
                default: false
                }
            }
    }
}

extension Config {
    /// The ALLOWED_USERS check, on every use of a token. An empty list allows any account (each
    /// still had to approve the sign-in in tado and know the passphrase).
    func allows(_ session: TadoSession) -> Bool {
        allowedUsers.value.isEmpty || allowedUsers.value.contains(session.email.value)
    }
}

extension Response {
    init(_ answer: MCP.HTTPResponse) {
        var headers = HTTPFields()
        for (name, value) in answer.headers {
            if let name = HTTPField.Name(name) { headers[name] = value }
        }
        let body: ResponseBody =
            switch answer.body {
            case .empty: .init()
            case .data(let data): .init(byteBuffer: ByteBuffer(data: data))
            case .stream(let events): .init(asyncSequence: events.map { ByteBuffer(data: $0) })
            }
        self.init(status: .init(code: answer.statusCode), headers: headers, body: body)
    }
}

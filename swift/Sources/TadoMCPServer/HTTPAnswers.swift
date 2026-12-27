import HTTPTypes
import Hummingbird
import Logging
import NIOCore
import TadoKit
import TadoTools

/// A request, plus the address it came from.
struct ServerRequestContext: RequestContext {
    var coreContext: CoreRequestContextStorage
    let peer: String?

    init(source: ApplicationRequestContextSource) {
        coreContext = .init(source: source)
        peer = source.channel.remoteAddress?.ipAddress
    }
}

extension Response {
    static func json(_ status: HTTPResponse.Status, _ body: JSON, headers: HTTPFields = [:]) -> Response {
        var headers = headers
        headers[.contentType] = "application/json; charset=utf-8"
        return Response(status: status, headers: headers, body: .init(byteBuffer: ByteBuffer(string: body.text())))
    }

    /// An error before any JSON-RPC request was read, so without an id.
    static func rpcError(
        _ status: HTTPResponse.Status, code: Int, _ message: String, headers: HTTPFields = [:]
    ) -> Response {
        .json(
            status, ["jsonrpc": "2.0", "error": ["code": .int(code), "message": .string(message)], "id": nil],
            headers: headers)
    }
}

/// One line per request: method, path, status, timing, IP. Never headers, bodies or query strings.
/// Also the last stop for errors, so none reaches a client in the framework's words.
struct RequestLog: RouterMiddleware {
    let logger: Logger
    let trustProxy: Config.TrustProxy

    func handle(
        _ request: Request, context: ServerRequestContext,
        next: (Request, ServerRequestContext) async throws -> Response
    ) async throws -> Response {
        let started = ContinuousClock.now
        let response: Response
        do {
            response = try await next(request, context)
        } catch let error as any HTTPResponseError where error.status == .notFound {
            response = .json(.notFound, ["error": "Not found"])
        } catch {
            logger.error("unhandled error", metadata: ["error": "\(type(of: error))"])
            response = .rpcError(.internalServerError, code: -32603, "Internal server error")
        }
        logger.info(
            "request",
            metadata: [
                "method": .string(request.method.rawValue),
                "path": .string(request.uri.path),
                "status": .stringConvertible(response.status.code),
                "ms": .stringConvertible((ContinuousClock.now - started).wholeMilliseconds),
                "ip": .string(request.clientAddress(context, trust: trustProxy)),
            ])
        return response
    }
}

extension Request {
    func clientAddress(_ context: ServerRequestContext, trust: Config.TrustProxy) -> String {
        let forwarded = HTTPField.Name("X-Forwarded-For").flatMap { headers[$0] }
        return ClientAddress.resolve(peer: context.peer, forwardedFor: forwarded, trust: trust)
    }
}

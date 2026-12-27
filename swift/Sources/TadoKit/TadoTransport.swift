public import AsyncHTTPClient
public import Foundation
import NIOCore
import NIOFoundationCompat
import NIOHTTP1

public enum HTTPMethod: String, Sendable {
    case get = "GET"
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
    case delete = "DELETE"
}

public struct TadoRequest: Sendable, Redacted {
    public let method: HTTPMethod
    public let host: TadoHost
    public let url: URL
    /// Nil when signing in: there isn't one yet.
    public let accessToken: Secret<String>?
    public let body: Data?
    public var contentType = "application/json"
}

public struct TadoResponse: Sendable, Redacted {
    public let status: Int
    /// Header values by lower-cased name.
    public let headers: [String: String]
    public let body: Data

    public init(status: Int, headers: [String: String] = [:], body: Data = Data()) {
        self.status = status
        self.headers = headers
        self.body = body
    }

    var isSuccess: Bool { (200..<300).contains(status) }
}

/// Sends one request to tado. The seam tests replace with a fake tado.
public protocol TadoTransport: Sendable {
    /// Any answer, whatever its status. Throws only when there was no answer. Never retries.
    func send(_ request: TadoRequest) async throws -> TadoResponse
}

/// The real tado, over one shared connection pool.
///
/// AsyncHTTPClient retries opening a connection, never a request it has sent, so a write can't be
/// applied twice.
public struct HTTPTadoTransport: TadoTransport {
    static let timeout: TimeAmount = .seconds(15)
    /// Far above tado's largest answer (a day report); stops a runaway body filling memory.
    static let maxBodyBytes = 8 * 1024 * 1024

    private let client: HTTPClient

    public init(client: HTTPClient) {
        self.client = client
    }

    /// Redirects are off: a redirect could carry the token to another host.
    public static var clientConfiguration: HTTPClient.Configuration {
        HTTPClient.Configuration(redirectConfiguration: .disallow)
    }

    public func send(_ request: TadoRequest) async throws -> TadoResponse {
        var http = HTTPClientRequest(url: request.url.absoluteString)
        http.method = .init(rawValue: request.method.rawValue)
        if let accessToken = request.accessToken {
            http.headers.add(name: "Authorization", value: "Bearer \(accessToken.value)")
        }
        http.headers.add(name: "Accept", value: "application/json")
        http.headers.add(name: "User-Agent", value: "tado-mcp")
        if let body = request.body {
            http.headers.add(name: "Content-Type", value: request.contentType)
            http.body = .bytes(ByteBuffer(data: body))
        }
        let response = try await client.execute(http, deadline: .now() + Self.timeout)
        // The status alone says whether a write landed, so a broken body isn't a failed request.
        let body = try? await response.body.collect(upTo: Self.maxBodyBytes)
        return TadoResponse(
            status: Int(response.status.code),
            headers: Dictionary(
                response.headers.map { ($0.name.lowercased(), $0.value) },
                uniquingKeysWith: { "\($0), \($1)" }
            ),
            body: body.map { Data(buffer: $0) } ?? Data()
        )
    }
}

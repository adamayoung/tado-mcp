/// Works out who a request came from behind a proxy, as Express's `trust proxy` does.
enum ClientAddress {
    /// The nearest address that isn't a trusted proxy.
    ///
    /// - Parameters:
    ///   - peer: The address on the other end of the connection.
    ///   - forwardedFor: X-Forwarded-For. Each proxy appends the address it heard from, so only the
    ///     entries trusted proxies added, at the end, can be believed.
    static func resolve(peer: String?, forwardedFor: String?, trust: Config.TrustProxy) -> String {
        let forwarded = (forwardedFor ?? "").split(separator: ",").map { $0.trimmed }.filter { !$0.isEmpty }
        let nearestFirst = [peer ?? "unknown"] + forwarded.reversed()
        let trusted: Int
        switch trust {
        case .hops(let count): trusted = count
        case .loopback: trusted = nearestFirst.prefix(while: isLoopback).count
        }
        return nearestFirst[min(trusted, nearestFirst.count - 1)]
    }

    /// App Service writes `ip:port`, and the port changes per connection. Drop it so every request
    /// from one client counts as the same one.
    static func withoutPort(_ address: String) -> String {
        if address.hasPrefix("["), let end = address.firstIndex(of: "]") {
            return String(address[address.index(after: address.startIndex)..<end])
        }
        let parts = address.split(separator: ":", omittingEmptySubsequences: false)
        return parts.count == 2 && parts[0].contains(".") ? String(parts[0]) : address
    }

    private static func isLoopback(_ address: String) -> Bool {
        let address = address.lowercased()
        let v4 = address.hasPrefix("::ffff:") ? String(address.dropFirst(7)) : address
        let octets = v4.split(separator: ".", omittingEmptySubsequences: false)
        return address == "::1" || (octets.count == 4 && octets[0] == "127" && octets.allSatisfy { UInt8($0) != nil })
    }
}

extension Substring {
    fileprivate var trimmed: String {
        String(drop { $0 == " " || $0 == "\t" }.reversed().drop { $0 == " " || $0 == "\t" }.reversed())
    }
}

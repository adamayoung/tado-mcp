public import Logging
public import TadoKit

/// Everything a tool needs about the current call. Built for every call, so nothing here outlives
/// it except the shared quota tracker and cache, which hold counts and tado data only.
public struct ToolContext: Sendable {
    /// Which account and homes. Never log the email or token.
    public let session: TadoSession
    /// tado's API, already bound to this session's access token.
    public let tado: TadoAPI
    /// Shared cache of tado answers (no tokens); use `cached`.
    public let cache: TadoCache
    /// tado's daily API quota per account, from its response headers.
    public let quota: QuotaTracker
    /// Tagged with a request id.
    public let logger: Logger

    /// The home a call is about: the one named, or the only one. Refuses homes outside the session.
    func resolveHome(_ homeID: Int?) throws -> Home {
        guard let homeID else {
            guard let only = session.homes.first, session.homes.count == 1 else {
                throw TadoError.invalid("This account has more than one home: pass homeId.")
            }
            return only
        }
        guard let home = session.homes.first(where: { $0.id == homeID }) else { throw TadoError.notFound }
        return home
    }

    /// Fetch through the shared cache, with lifetimes scaled to the account's tado quota.
    ///
    /// - Parameter maxAge: Ask tado again when the entry is older than this. Writes pass 0 for the
    ///   state they're about to change: an undo built from an older copy would put back the wrong
    ///   thing.
    func cached<Value: Sendable>(
        _ kind: CacheKind, _ key: String, maxAge: Milliseconds? = nil,
        load: @escaping @Sendable () async throws -> Value
    ) async throws -> Cached<Value> {
        try await cache.get(
            account: session.accountKey, kind: kind, key: key,
            dailyLimit: quota.snapshot(account: session.accountKey)?.limit, maxAge: maxAge, load: load)
    }

    /// After a write, forget the cached data it changed, so the next read asks tado. Writes don't
    /// refetch themselves: that would spend a call the user may never need.
    func forget(_ kind: CacheKind, _ key: String? = nil) async {
        await cache.invalidate(account: session.accountKey, kind: kind, key: key)
    }
}

extension Cached {
    /// Freshness fields every answer built from tado data carries.
    var freshness: [JSON.Member] {
        let asOf = JSON.Member("asOf", .string(isoTimestamp(asOf)))
        guard stale else { return [asOf] }
        return [
            asOf, .init("stale", true),
            .init(
                "staleNote",
                "tado is refusing calls for now (usually the daily API quota), so this is the last data fetched."),
        ]
    }
}

extension SchemaType {
    static let homeIDDescription = "The homeId from list_homes. Can be left out when the account has one home."
    static let roomIDDescription = "The roomId from list_rooms or get_room_state."
}

extension InputSchema.Property {
    /// For tools that act on one home. Optional when the account has only one.
    static let homeID = optional("homeId", .id, SchemaType.homeIDDescription)
    /// For tools that act on one room.
    static let roomID = required("roomId", .id, SchemaType.roomIDDescription)
}

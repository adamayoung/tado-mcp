public import Foundation

/// The parity kit's golden files, made by the TypeScript server.
public enum Golden {
    public static func file(_ name: String) throws -> Data {
        let repository = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent()
        return try Data(contentsOf: repository.appending(path: "parity/golden/\(name)"))
    }
}

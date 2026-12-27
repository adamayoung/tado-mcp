import TadoKit

extension TadoTool {
    /// Home discovery: the entry point every other tool's `homeId` comes from.
    static let listHomes = TadoTool(
        name: "list_homes",
        title: "List homes",
        description: "List the tado X homes on the account, each with a homeId for the other tools, its "
            + "name and time zone. Costs no tado API calls. Call this first.",
        effect: .read
    ) { context in
        let homes = context.session.homes.map { home -> JSON in
            ["homeId": .int(home.id), "name": .string(home.name), "timeZone": .string(home.timeZone)]
        }
        return .json(["homes": .array(homes)], details: ["homes": .int(homes.count), "tadoCalls": 0])
    }
}

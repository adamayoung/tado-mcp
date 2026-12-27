import Foundation
import MCP
import Testing

@testable import TadoTools

struct InputSchemaTests {
    /// One of every type the tools use, with nesting.
    let schema = InputSchema(
        .homeID,
        .roomID,
        .optional("temperature", .number(5...30), "Target."),
        .optional("price", .positiveNumber(through: 1000), "Price."),
        .optional("minutes", .integer(5...1440), "How long."),
        .optional("off", .boolean, "Off."),
        .optional("until", .oneOf(["timer", "resumed"]), "When."),
        .optional("name", .string(length: 1...3), "Name."),
        .optional(
            "blocks",
            .array(
                of: .object(InputSchema(.required("start", .string(pattern: #"^\d\d:\d\d$"#), "Start."))), count: 1...2),
            "Blocks."))

    func problem(_ arguments: [String: Value]) -> String? {
        schema.problem(with: arguments.merging(["roomId": 1]) { given, _ in given })
    }

    @Test func `accepts good arguments and ignores unknown ones`() {
        #expect(
            problem([
                "homeId": 1234, "temperature": 21, "price": 0.5, "minutes": 5, "off": false, "until": "timer",
                "name": "abc", "blocks": [["start": "07:00"]], "extra": "ignored",
            ]) == nil)
    }

    @Test(
        arguments: [
            (["roomId": nil], "roomId must be a whole number above 0"),
            (["roomId": "x"], "roomId must be a whole number above 0"),
            (["roomId": 1.5], "roomId must be a whole number above 0"),
            (["homeId": 0], "homeId must be a whole number above 0"),
            (["temperature": 30.1], "temperature must be a number from 5 to 30"),
            (["temperature": "21"], "temperature must be a number from 5 to 30"),
            (["price": 0], "price must be a number above 0, up to 1000"),
            (["minutes": 4], "minutes must be a whole number from 5 to 1440"),
            (["off": "true"], "off must be true or false"),
            (["until": "never"], "until must be one of timer, resumed"),
            (["name": ""], "name must be 1 to 3 characters long"),
            (["blocks": []], "blocks must be a list of 1 to 2 items"),
            (["blocks": [["start": "07:00"], [:]]], "blocks[1].start is required"),
            (["blocks": [["start": "07:00\n"]]], #"blocks[0].start must match ^\d\d:\d\d$"#),
        ] as [([String: Value], String)])
    func `explains bad arguments without quoting them`(arguments: [String: Value], expected: String) {
        #expect(problem(arguments) == expected)
    }

    @Test func `says what's missing`() {
        #expect(schema.problem(with: [:]) == "roomId is required")
    }

    @Test func `publishes JSON Schema`() throws {
        let expected = """
            {"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","required":["roomId"],"properties":{
            "homeId":{"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991,
              "description":"The homeId from list_homes. Can be left out when the account has one home."},
            "roomId":{"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991,
              "description":"The roomId from list_rooms or get_room_state."},
            "temperature":{"type":"number","minimum":5,"maximum":30,"description":"Target."},
            "price":{"type":"number","exclusiveMinimum":0,"maximum":1000,"description":"Price."},
            "minutes":{"type":"integer","minimum":5,"maximum":1440,"description":"How long."},
            "off":{"type":"boolean","description":"Off."},
            "until":{"type":"string","enum":["timer","resumed"],"description":"When."},
            "name":{"type":"string","minLength":1,"maxLength":3,"description":"Name."},
            "blocks":{"type":"array","minItems":1,"maxItems":2,"description":"Blocks.","items":{"type":"object",
              "required":["start"],"properties":{
                "start":{"type":"string","pattern":"^\\\\d\\\\d:\\\\d\\\\d$","description":"Start."}}}}}}
            """
        #expect(try schema.value == JSONDecoder().decode(Value.self, from: Data(expected.utf8)))
    }
}

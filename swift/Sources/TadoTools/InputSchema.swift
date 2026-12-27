import Foundation
public import MCP

/// A tool's arguments: the JSON Schema clients see, and the check every call passes before the
/// handler runs. The MCP SDK publishes a schema but doesn't enforce it, so this does both from one
/// description. It covers what the tools use, not all of JSON Schema.
public struct InputSchema: Sendable {
    public struct Property: Sendable {
        let name: String
        let type: SchemaType
        let description: String?
        let required: Bool

        public static func required(_ name: String, _ type: SchemaType, _ description: String) -> Property {
            Property(name: name, type: type, description: description, required: true)
        }

        public static func optional(_ name: String, _ type: SchemaType, _ description: String) -> Property {
            Property(name: name, type: type, description: description, required: false)
        }
    }

    public let properties: [Property]

    public init(_ properties: Property...) {
        self.properties = properties
    }

    /// The schema as `tools/list` publishes it, field for field what the TypeScript server sends.
    public var value: Value {
        guard case .object(var schema) = objectSchema else { return objectSchema }
        schema["$schema"] = "https://json-schema.org/draft/2020-12/schema"
        return .object(schema)
    }

    var objectSchema: Value {
        var schema: [String: Value] = ["type": "object"]
        schema["properties"] = .object(
            Dictionary(
                properties.map { property in
                    var field = property.type.schema
                    if let description = property.description { field["description"] = .string(description) }
                    return (property.name, .object(field))
                }, uniquingKeysWith: { $1 }))
        let required = properties.filter(\.required).map { Value.string($0.name) }
        if !required.isEmpty { schema["required"] = .array(required) }
        return .object(schema)
    }

    /// What's wrong with `arguments`, in words a model can act on, or nil. Unknown arguments are
    /// ignored, as today. The caller's values are never quoted back.
    func problem(with arguments: [String: Value], path: String = "") -> String? {
        for property in properties {
            let path = path.isEmpty ? property.name : "\(path).\(property.name)"
            guard let value = arguments[property.name] else {
                if property.required { return "\(path) is required" }
                continue
            }
            if let problem = property.type.problem(with: value, path: path) { return problem }
        }
        return nil
    }
}

public indirect enum SchemaType: Sendable {
    /// A tado id: a whole number above 0.
    case id
    case integer(ClosedRange<Int>)
    case number(ClosedRange<Double>)
    /// A number above 0, up to `through`.
    case positiveNumber(through: Double)
    case boolean
    /// Text, with bounds counted as JavaScript does (UTF-16 units) and an anchored pattern.
    case string(length: ClosedRange<Int>? = nil, maxLength: Int? = nil, pattern: String? = nil)
    case oneOf([String])
    case array(of: SchemaType, count: ClosedRange<Int>)
    case object(InputSchema)

    var schema: [String: Value] {
        switch self {
        case .id:
            return ["type": "integer", "exclusiveMinimum": 0, "maximum": .int(9_007_199_254_740_991)]
        case .integer(let range):
            return ["type": "integer", "minimum": .int(range.lowerBound), "maximum": .int(range.upperBound)]
        case .number(let range):
            return [
                "type": "number", "minimum": Self.number(range.lowerBound), "maximum": Self.number(range.upperBound),
            ]
        case .positiveNumber(let through):
            return ["type": "number", "exclusiveMinimum": 0, "maximum": Self.number(through)]
        case .boolean:
            return ["type": "boolean"]
        case .string(let length, let maxLength, let pattern):
            var schema: [String: Value] = ["type": "string"]
            if let length { schema["minLength"] = .int(length.lowerBound) }
            if let longest = length?.upperBound ?? maxLength { schema["maxLength"] = .int(longest) }
            if let pattern { schema["pattern"] = .string(pattern) }
            return schema
        case .oneOf(let options):
            return ["type": "string", "enum": .array(options.map(Value.string))]
        case .array(let element, let count):
            return [
                "type": "array", "items": .object(element.schema),
                "minItems": .int(count.lowerBound), "maxItems": .int(count.upperBound),
            ]
        case .object(let schema):
            return schema.objectSchema.objectValue ?? [:]
        }
    }

    func problem(with value: Value, path: String) -> String? {
        switch self {
        case .id:
            guard let id = value.intValue, id > 0, id <= 9_007_199_254_740_991 else {
                return "\(path) must be a whole number above 0"
            }
        case .integer(let range):
            guard let number = value.intValue, range.contains(number) else {
                return "\(path) must be a whole number from \(range.lowerBound) to \(range.upperBound)"
            }
        case .number(let range):
            guard let number = value.numberValue, range.contains(number) else {
                return "\(path) must be a number from \(range.lowerBound.short) to \(range.upperBound.short)"
            }
        case .positiveNumber(let through):
            guard let number = value.numberValue, number > 0, number <= through else {
                return "\(path) must be a number above 0, up to \(through.short)"
            }
        case .boolean:
            guard value.boolValue != nil else { return "\(path) must be true or false" }
        case .string(let length, let maxLength, let pattern):
            guard let text = value.stringValue else { return "\(path) must be text" }
            let count = text.utf16.count
            if let length, !length.contains(count) {
                return "\(path) must be \(length.lowerBound) to \(length.upperBound) characters long"
            }
            if let maxLength, count > maxLength { return "\(path) must be at most \(maxLength) characters long" }
            if let pattern, text.range(of: pattern, options: .regularExpression) != text.startIndex..<text.endIndex {
                return "\(path) must match \(pattern)"
            }
        case .oneOf(let options):
            guard let text = value.stringValue, options.contains(text) else {
                return "\(path) must be one of \(options.joined(separator: ", "))"
            }
        case .array(let element, let count):
            guard let items = value.arrayValue, count.contains(items.count) else {
                return "\(path) must be a list of \(count.lowerBound) to \(count.upperBound) items"
            }
            for (index, item) in items.enumerated() {
                if let problem = element.problem(with: item, path: "\(path)[\(index)]") { return problem }
            }
        case .object(let schema):
            guard let object = value.objectValue else { return "\(path) must be an object" }
            return schema.problem(with: object, path: path)
        }
        return nil
    }

    /// Whole bounds publish as `5`, not `5.0`, like the TypeScript server's.
    private static func number(_ value: Double) -> Value {
        Int(exactly: value).map(Value.int) ?? .double(value)
    }
}

extension Double {
    fileprivate var short: String { Int(exactly: self).map(String.init) ?? String(self) }
}

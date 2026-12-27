import TadoKit
import Testing

struct URLFormTests {
    @Test(arguments: [
        ("a=1&b=two+words", [["a", "1"], ["b", "two words"]]),
        ("a=%2B%20%c3%a9", [["a", "+ é"]]),
        ("a=1=2&&b&=c", [["a", "1=2"], ["b", ""], ["", "c"]]),
        // Broken escapes stand for themselves, and nothing traps at the end of the text.
        ("a=%&b=%4&c=%zz&d=%41", [["a", "%"], ["b", "%4"], ["c", "%zz"], ["d", "A"]]),
        ("", []),
    ])
    func `reads forms as browsers do`(text: String, fields: [[String]]) {
        #expect(URLForm(encoded: text).fields.map { [$0.name, $0.value] } == fields)
    }

    @Test func `writes what it reads`() {
        let form = URLForm([.init("a b", "é&=+%?/#"), .init("c", "*-._~\r\n")])
        #expect(form.encoded == "a+b=%C3%A9%26%3D%2B%25%3F%2F%23&c=*-._%7E%0D%0A")
        #expect(URLForm(encoded: form.encoded).fields == form.fields)
    }

    @Test func `replaces every field of a name`() {
        var form = URLForm(encoded: "iss=a&x=1&iss=b")
        form.set("iss", "ours")
        #expect(form.encoded == "x=1&iss=ours")
    }
}

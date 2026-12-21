// swiftc -D TESTING packaging/edge-luma.swift tests/adaptive.swift -o /tmp/edge-samples && /tmp/edge-samples | node tests/adaptive.js
import Foundation

@main
struct TestSamples {
    static func main() throws {
        let w = EdgeSamples.width, h = EdgeSamples.height
        var pixels = [UInt8](repeating: 255, count: w * h * 4)
        // Top: black to white. Bottom: white to black. Sides switch halfway down.
        for y in 0..<h {
            for x in 0..<w where (x < w/2) == (y < h/2) {
                let i = (y * w + x) * 4
                pixels[i] = 0
                pixels[i+1] = 0
                pixels[i+2] = 0
            }
        }
        let frame = EdgeSamples(rgba: pixels)
        precondition(frame.top.count == 16 && frame.left.count == 9)
        precondition(frame.left[4] == 0.5 && frame.right[4] == 0.5)
        precondition(frame.top.first == frame.left.first && frame.top.last == frame.right.first)
        precondition(frame.bottom.first == frame.left.last && frame.bottom.last == frame.right.last)
        // Ignore small changes, then detect a single patch changing.
        for value: UInt8 in [6, 18] {
            for y in 0..<4 {
                for x in 8..<12 {
                    pixels[(y * w + x) * 4 + 1] = value
                }
            }
            let next = EdgeSamples(rgba: pixels)
            precondition(next.changed(from: frame) == (value == 18))
        }
        print(String(decoding: try JSONEncoder().encode(frame), as: UTF8.self))
    }
}

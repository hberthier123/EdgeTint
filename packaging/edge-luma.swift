import Foundation
import AppKit
import CoreGraphics
import ScreenCaptureKit

final class WakeSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false
    func trigger() {
        lock.lock(); flag = true; lock.unlock()
    }
    func consume() -> Bool {
        lock.lock(); let v = flag; flag = false; lock.unlock()
        return v
    }
}

// A 4×4 patch covers roughly 160×160 points on a 5K Retina desktop.
// Both axes use the same four corner samples. Rows run from top to bottom.
struct EdgeSamples: Encodable {
    static let width = 64, height = 36, tile = 4
    let ok = true
    let top, bottom, left, right: [Double]

    init(rgba: [UInt8]) {
        let columns = Self.width / Self.tile, rows = Self.height / Self.tile
        func patch(_ col: Int, _ row: Int) -> Double {
            var sum = 0.0
            for dy in 0..<Self.tile {
                var i = ((row * Self.tile + dy) * Self.width + col * Self.tile) * 4
                for _ in 0..<Self.tile {
                    sum += 0.2126 * Double(rgba[i]) + 0.7152 * Double(rgba[i+1]) + 0.0722 * Double(rgba[i+2])
                    i += 4
                }
            }
            let mean = sum / Double(Self.tile * Self.tile * 255)
            return (mean * 1000).rounded() / 1000
        }
        let first = (0..<columns).map { patch($0, 0) }
        let last = (0..<columns).map { patch($0, rows - 1) }
        func side(_ col: Int) -> [Double] {
            [first[col]] + (1..<(rows - 1)).map { patch(col, $0) } + [last[col]]
        }
        top = first
        bottom = last
        left = side(0)
        right = side(columns - 1)
    }

    func changed(from previous: Self) -> Bool {
        for (new, old) in [(top, previous.top), (bottom, previous.bottom),
                           (left, previous.left), (right, previous.right)] {
            if zip(new, old).contains(where: { abs($0 - $1) >= 0.03 }) { return true }
        }
        return false
    }
}

#if !TESTING
@main
#endif
struct EdgeLuma {
    static func main() async {
        let args = CommandLine.arguments
        guard let di = args.firstIndex(of: "--display"), di + 1 < args.count, let id = UInt32(args[di + 1]),
              let ui = args.firstIndex(of: "--uuid"), ui + 1 < args.count else { return }
        func validTarget() -> Bool {
            guard CGDisplayIsActive(id) != 0,
                  CGDisplayIsInMirrorSet(id) == 0, CGDisplayIsInHWMirrorSet(id) == 0,
                  let uuid = CGDisplayCreateUUIDFromDisplayID(id)?.takeRetainedValue() else { return false }
            return CFUUIDCreateString(nil, uuid) as String == args[ui + 1]
        }
        guard validTarget() else { return }
        let once = args.contains("--once")
        var intervalMs = 150
        var outPath = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/EdgeTint/luma.json")
        var i = 1
        while i < args.count {
            if args[i] == "--interval", i + 1 < args.count, let v = Int(args[i + 1]) {
                intervalMs = max(80, min(2000, v)); i += 2
            } else if args[i] == "--out", i + 1 < args.count {
                outPath = args[i + 1]; i += 2
            } else {
                i += 1
            }
        }

        if !CGPreflightScreenCaptureAccess() {
            _ = CGRequestScreenCaptureAccess()
            let msg = "{\"ok\":false,\"permission\":false,\"ts\":\(Int(Date().timeIntervalSince1970))}\n"
            if once {
                print(msg, terminator: "")
                return
            }
            writeAtomic(msg, to: outPath)
            while !CGPreflightScreenCaptureAccess() {
                if getppid() == 1 { return }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }

        let wake = WakeSignal()
        if !once {
            let nc = NSWorkspace.shared.notificationCenter
            nc.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: nil) { _ in wake.trigger() }
            nc.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: nil) { _ in wake.trigger() }
        }

        let cfg = SCStreamConfiguration()
        cfg.width = EdgeSamples.width
        cfg.height = EdgeSamples.height
        cfg.showsCursor = false
        cfg.scalesToFit = true

        var cachedFilter: SCContentFilter? = nil
        var filterAge = Date.distantPast
        var last: EdgeSamples?
        var quiet = 0
        let encoder = JSONEncoder()
        var buf = [UInt8](repeating: 0, count: EdgeSamples.width * EdgeSamples.height * 4)
        let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

        while true {
            if !validTarget() || (!once && getppid() == 1) { return }
            if cachedFilter == nil || Date().timeIntervalSince(filterAge) > 10.0 {
                if let f = await buildFilter(id) {
                    cachedFilter = f
                    filterAge = Date()
                }
            }
            if let filter = cachedFilter, let luma = await sampleEdges(filter: filter, cfg: cfg, buf: &buf, cs: cs) {
                if let last, !luma.changed(from: last) {
                    quiet = min(quiet + 1, 6)
                } else if let data = try? encoder.encode(luma) {
                    let json = String(decoding: data, as: UTF8.self) + "\n"
                    if once {
                        print(json, terminator: "")
                        return
                    }
                    writeAtomic(json, to: outPath)
                    last = luma
                    quiet = 0
                }
            } else {
                cachedFilter = nil
                if once {
                    print("{\"ok\":false,\"permission\":true}\n", terminator: "")
                    return
                }
            }

            // Sleep in 30ms slices so app/space switches wake immediately
            let delay = quiet >= 6 ? max(intervalMs, 450) : intervalMs
            let slices = max(1, delay / 30)
            for _ in 0..<slices {
                if wake.consume() { quiet = 0; break }
                try? await Task.sleep(nanoseconds: 30_000_000)
            }
        }
    }

    static func writeAtomic(_ text: String, to path: String) {
        let dir = (path as NSString).deletingLastPathComponent
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? text.write(toFile: path, atomically: true, encoding: .utf8)
    }

    static func buildFilter(_ id: CGDirectDisplayID) async -> SCContentFilter? {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else {
            return nil
        }
        guard let display = content.displays.first(where: { $0.displayID == id }) else {
            return nil
        }
        let excluded = content.windows.filter { win in
            guard let bid = win.owningApplication?.bundleIdentifier else { return false }
            return bid == "app.edgetint.EdgeTint" || bid == "com.apple.ScriptEditor.id.EdgeTint"
        }
        return SCContentFilter(display: display, excludingWindows: excluded)
    }

    static func sampleEdges(filter: SCContentFilter, cfg: SCStreamConfiguration, buf: inout [UInt8], cs: CGColorSpace) async -> EdgeSamples? {
        guard let cg = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) else {
            return nil
        }
        let w = EdgeSamples.width, h = EdgeSamples.height
        let drawn = buf.withUnsafeMutableBytes { bytes -> Bool in
            guard let ctx = CGContext(
                data: bytes.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            ctx.interpolationQuality = .low
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        return drawn ? EdgeSamples(rgba: buf) : nil
    }
}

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

@main
struct EdgeLuma {
    static func main() async {
        let args = CommandLine.arguments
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
        cfg.width = 64
        cfg.height = 36
        cfg.showsCursor = false
        cfg.scalesToFit = true

        var cachedFilter: SCContentFilter? = nil
        var filterAge = Date.distantPast
        var last: (Double, Double, Double, Double)? = nil
        var seq = 0
        var buf = [UInt8](repeating: 0, count: 64 * 36 * 4)
        let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

        while true {
            if !once && getppid() == 1 { return }
            if cachedFilter == nil || Date().timeIntervalSince(filterAge) > 10.0 {
                if let f = await buildFilter() {
                    cachedFilter = f
                    filterAge = Date()
                }
            }
            if let filter = cachedFilter, let luma = await sampleEdges(filter: filter, cfg: cfg, buf: &buf, cs: cs) {
                let changed: Bool
                if let p = last {
                    changed = abs(luma.0 - p.0) >= 0.018 || abs(luma.1 - p.1) >= 0.018 ||
                              abs(luma.2 - p.2) >= 0.018 || abs(luma.3 - p.3) >= 0.018
                } else {
                    changed = true
                }
                if changed || once {
                    last = luma
                    seq += 1
                    let json = String(
                        format: "{\"ok\":true,\"seq\":%d,\"top\":%.3f,\"bottom\":%.3f,\"left\":%.3f,\"right\":%.3f}\n",
                        seq, luma.0, luma.1, luma.2, luma.3
                    )
                    if once {
                        print(json, terminator: "")
                        return
                    }
                    writeAtomic(json, to: outPath)
                }
            } else {
                cachedFilter = nil
                if once {
                    print("{\"ok\":false,\"permission\":true}\n", terminator: "")
                    return
                }
            }

            // Sleep in 30ms slices so app/space switches wake immediately
            let slices = max(1, intervalMs / 30)
            for _ in 0..<slices {
                if wake.consume() { break }
                try? await Task.sleep(nanoseconds: 30_000_000)
            }
        }
    }

    static func writeAtomic(_ text: String, to path: String) {
        let dir = (path as NSString).deletingLastPathComponent
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? text.write(toFile: path, atomically: true, encoding: .utf8)
    }

    static func buildFilter() async -> SCContentFilter? {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else {
            return nil
        }
        let mainID = CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == mainID }) ?? content.displays.first else {
            return nil
        }
        let excluded = content.windows.filter { win in
            guard let bid = win.owningApplication?.bundleIdentifier else { return false }
            return bid == "app.edgetint.EdgeTint" || bid == "com.apple.ScriptEditor.id.EdgeTint"
        }
        return SCContentFilter(display: display, excludingWindows: excluded)
    }

    static func sampleEdges(filter: SCContentFilter, cfg: SCStreamConfiguration, buf: inout [UInt8], cs: CGColorSpace) async -> (Double, Double, Double, Double)? {
        guard let cg = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) else {
            return nil
        }
        let w = 64, h = 36
        guard let ctx = CGContext(
            data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.interpolationQuality = .low
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))

        func avgLuma(x0: Int, x1: Int, y0: Int, y1: Int) -> Double {
            var sum = 0.0
            var count = 0
            for y in y0..<y1 {
                let row = y * w * 4
                for x in x0..<x1 {
                    let idx = row + x * 4
                    let r = Double(buf[idx]) / 255.0
                    let g = Double(buf[idx + 1]) / 255.0
                    let b = Double(buf[idx + 2]) / 255.0
                    sum += 0.2126 * r + 0.7152 * g + 0.0722 * b
                    count += 1
                }
            }
            return count > 0 ? sum / Double(count) : 0.5
        }

        let top    = avgLuma(x0: 0, x1: w, y0: 0, y1: 4)
        let bottom = avgLuma(x0: 0, x1: w, y0: h - 4, y1: h)
        let left   = avgLuma(x0: 0, x1: 6, y0: 4, y1: h - 4)
        let right  = avgLuma(x0: w - 6, x1: w, y0: 4, y1: h - 4)
        return (top, bottom, left, right)
    }
}

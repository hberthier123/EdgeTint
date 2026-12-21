// edge-exact: the "Exact" method's helper. EdgeTint starts it and stops it.
//
// Four click-through windows cover the edge bands, where EdgeTint's own overlay would be. Each holds a translucent
// layer worked out per pixel from a ScreenCaptureKit capture of its band, so that what shows through ends up at
// EdgeTint's gain in linear light: black stays black, and light and dark are both right. The center is untouched,
// and the desktop below stays live: only the small correction waits for the capture.
//
// Cost: the captures leave nothing out, so macOS copies them from the frame it has already composited. (Leaving
// a window out, or marking it unshareable, makes it composite the screen a second time for the capture, and that
// costs every app frames.) Our own layer is therefore in the capture too, and the shader takes it back out:
// shown = premul + (1 - alpha) × live, so live = (shown - premul) / (1 - alpha). The layer is a few % opaque at
// most, so an error in that estimate (rounding, motion between captures) moves the result by hundredths of a
// code. A band whose pixels don't change gets no frames, only the parts a capture reports changed are estimated
// again, and a band is redrawn only when its layer changes, and only where it changed: a still screen, or motion
// away from the edges, costs nothing. The work is all compute passes: under a game or a render, a render pass of ours would contend with
// theirs and cost them frames; compute runs beside them.
//
// EdgeTint writes what to draw to --state (exact.json, rewritten on every change): on/off, screen size
// and band width in points, corner balance, the compare half, and per edge 16 gains from the edge
// inward (its own profile()). This draws them with EdgeTint's geometry, as renderEdgeImage does.
// It reports to --status (exact-status.json): {"ok":true} once the captures run, {"ok":false,"waiting":true}
// while they can't (it keeps trying), {"ok":false,"permission":false} without Screen Recording permission (then
// quits; EdgeTint retries). It quits when EdgeTint does, and when the screen layout changes (EdgeTint starts it again).
//
// Usage: edge-exact [--state PATH] [--status PATH]

import AppKit
import Accelerate
import CoreMedia
import CoreVideo
import IOSurface
import Metal
import QuartzCore
import ScreenCaptureKit

setvbuf(stdout, nil, _IOLBF, 0)

let args = CommandLine.arguments
func argValue(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}
let supportDir = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/EdgeTint")
let statePath = argValue("--state") ?? supportDir + "/exact.json"
let statusPath = argValue("--status") ?? supportDir + "/exact-status.json"
let requestedID = argValue("--display").flatMap(UInt32.init) ?? kCGNullDirectDisplay
let requestedUUID = argValue("--uuid") ?? ""
func pairedScreen() -> NSScreen? {
    guard requestedID != kCGNullDirectDisplay, CGDisplayIsActive(requestedID) != 0,
          CGDisplayIsInMirrorSet(requestedID) == 0, CGDisplayIsInHWMirrorSet(requestedID) == 0,
          let uuid = CGDisplayCreateUUIDFromDisplayID(requestedID)?.takeRetainedValue(),
          CFUUIDCreateString(nil, uuid) as String == requestedUUID else { return nil }
    return NSScreen.screens.first { ($0.deviceDescription[.init("NSScreenNumber")] as? NSNumber)?.uint32Value == requestedID }
}
let parentPID = getppid()
let debugRects = ProcessInfo.processInfo.environment["EXACT_STATS"] == "rects"
let debugStats = ProcessInfo.processInfo.environment["EXACT_STATS"] != nil

// mach_absolute_time ticks (ScreenCaptureKit's display time) -> seconds, as CACurrentMediaTime counts them
let timebase: mach_timebase_info_data_t = { var t = mach_timebase_info_data_t(); mach_timebase_info(&t); return t }()
func hostSeconds(_ ticks: UInt64) -> Double { Double(ticks) * Double(timebase.numer) / Double(timebase.denom) / 1e9 }

func writeStatus(_ fields: [String: Any]) {
    var o = fields
    o["pid"] = Int(getpid())
    o["ts"] = Date().timeIntervalSince1970
    try? FileManager.default.createDirectory(atPath: supportDir, withIntermediateDirectories: true)
    if let d = try? JSONSerialization.data(withJSONObject: o) {
        try? d.write(to: URL(fileURLWithPath: statusPath), options: .atomic)
    }
}

// MARK: what EdgeTint wants drawn

struct State: Equatable {
    var on: Bool
    var W: Double, H: Double, w: Double, corner: Double
    var compare: Int, bandX: Double, bandW: Double
    var edges: [String: [[Double]]]
}

func readState() -> State? {
    guard let d = FileManager.default.contents(atPath: statePath),
          let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
          let s = o["screen"] as? [Double], s.count == 2, s[0] > 0, s[1] > 0,
          let w = o["widthPt"] as? Double,
          let e = o["edges"] as? [String: [[Double]]],
          ["top", "bottom", "left", "right"].allSatisfy({ (e[$0]?.count ?? 0) >= 2 && e[$0]!.allSatisfy { $0.count >= 3 } })
    else { return nil }
    let band = (o["band"] as? [Double]) ?? [0, s[0]]
    return State(on: (o["on"] as? Bool) ?? true, W: s[0], H: s[1], w: max(1, w), corner: (o["corner"] as? Double) ?? 1,
                 compare: (o["compare"] as? Int) ?? 0, bandX: band.first ?? 0, bandW: band.count > 1 ? band[1] : s[0],
                 edges: e)
}

typealias RGB = (r: Double, g: Double, b: Double)

// 1 - gain along an edge's profile; t is 0 at the screen edge and 1 where the band ends
func loss(_ prof: [[Double]], _ t: Double) -> RGB {
    if t >= 1 { return (0, 0, 0) }
    let x = max(0, t) * Double(prof.count - 1)
    let i = min(Int(x), prof.count - 2), f = x - Double(i)
    let a = prof[i], b = prof[i + 1]
    return (1 - (a[0] + (b[0] - a[0]) * f), 1 - (a[1] + (b[1] - a[1]) * f), 1 - (a[2] + (b[2] - a[2]) * f))
}

// Top or bottom band as EdgeTint's renderEdgeImage draws it: the straight edge, or near a corner its
// quarter-circle blend with that side's band (only on a side the compare mode corrects).
func bandLoss(_ s: State, _ edge: String, x: Double, dV: Double, leftOn: Bool, rightOn: Bool) -> RGB {
    let uV = 1 - dV
    var uH = 0.0, side = "left"
    if leftOn && x < s.w { uH = 1 - x / s.w; side = "left" } else if rightOn && s.W - x < s.w { uH = 1 - (s.W - x) / s.w; side = "right" }
    if uH <= 0 { return loss(s.edges[edge]!, dV) }
    let r = min(1, (uV * uV + uH * uH).squareRoot())
    let lv = loss(s.edges[edge]!, 1 - r), lh = loss(s.edges[side]!, 1 - r)
    let c = (1 + (s.corner - 1) * uV * uH) / (uV + uH)
    return ((uV * lv.r + uH * lh.r) * c, (uV * lv.g + uH * lh.g) * c, (uV * lv.b + uH * lh.b) * c)
}

// Whole-screen gain map, one texel per 4 points, row 0 at the top
func gainMap(_ s: State) -> (w: Int, h: Int, data: [Float]) {
    let nx = max(2, Int((s.W / 4).rounded())), ny = max(2, Int((s.H / 4).rounded()))
    let leftOn = s.compare != 2, rightOn = s.compare != 1
    var out = [Float](repeating: 1, count: nx * ny * 4)
    for j in 0..<ny {
        let y = (Double(j) + 0.5) / Double(ny) * s.H
        for i in 0..<nx {
            let x = (Double(i) + 0.5) / Double(nx) * s.W
            var l: RGB = (0, 0, 0)
            if y < s.w || s.H - y < s.w {
                if x >= s.bandX && x <= s.bandX + s.bandW {
                    let top = y < s.w
                    l = bandLoss(s, top ? "top" : "bottom", x: x, dV: (top ? y : s.H - y) / s.w, leftOn: leftOn, rightOn: rightOn)
                }
            } else if x < s.w {
                if leftOn { l = loss(s.edges["left"]!, x / s.w) }
            } else if s.W - x < s.w {
                if rightOn { l = loss(s.edges["right"]!, (s.W - x) / s.w) }
            }
            let k = (j * nx + i) * 4
            out[k] = Float(min(1, max(0, 1 - l.r)))
            out[k + 1] = Float(min(1, max(0, 1 - l.g)))
            out[k + 2] = Float(min(1, max(0, 1 - l.b)))
        }
    }
    return (nx, ny, out)
}

// How far in from the screen's edges (points) the gains still move white by a quarter of a code or more. EdgeTint's
// band runs on to where its profile reaches 1, but the last few points change nothing anyone can see: the bands
// stop here, and that much less is captured, worked out and drawn.
func reach(_ m: (w: Int, h: Int, data: [Float]), _ s: State) -> Double {
    var far = 0.0
    for j in 0..<m.h {
        for i in 0..<m.w {
            let k = (j * m.w + i) * 4
            guard 1 - min(m.data[k], m.data[k + 1], m.data[k + 2]) >= 0.25 / 255 else { continue }
            let x = (Double(i) + 0.5) / Double(m.w) * s.W, y = (Double(j) + 0.5) / Double(m.h) * s.H
            far = max(far, min(min(x, s.W - x), min(y, s.H - y)))
        }
    }
    return min(s.w, (far + 4).rounded(.up)) // + the texel's half, and its neighbour's that blends into it
}

// MARK: Metal

let shaderSource = """
#include <metal_stdlib>
using namespace metal;
// A band: where it starts on screen and the screen size (pixels), its own size, the estimates' spread (2), and the
// part of it a dispatch covers.
struct Band { float2 origin; float2 screen; uint2 size; float still; float pad; uint2 offset; uint2 extent; };
constexpr sampler lin(filter::linear, address::clamp_to_edge);
static float hash12(float2 p) {
    float3 p3 = fract(float3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}
static float3 toLinear(float3 e) { return select(pow((e + 0.055) / 1.055, 2.4), e / 12.92, e <= 0.04045); }
static float3 toEncoded(float3 l) { return select(1.055 * pow(l, 1.0 / 2.4) - 0.055, l * 12.92, l <= 0.0031308); }

// The layer over live 8-bit codes `input` at screen pixel sp, premultiplied, 0...1. Source-over gives
// shown = premul + (1 - alpha) * live, and for a still pixel premul = alpha * input - cut. It uses the least
// coverage that can subtract the cut without negative color, so whatever moves below stays close to live.
static float4 overlay(float3 input, float3 g, float2 sp) {
    if (all(g >= 0.99999)) return float4(0.0);
    // EdgeTint's gain g is what white becomes, so in linear light every pixel is scaled by toLinear(g)
    float3 o = toEncoded(toLinear(input / 255.0) * toLinear(g));
    // +-1 LSB triangular dither so the 8-bit output doesn't band; none on (near-)black or full white
    float n = (hash12(sp) + hash12(sp + 17.17) - 1.0) / 255.0;
    o += n * step(0.02, o) * step(o, 0.996) * step(g, 0.99999);
    float3 cut = max(0.0, input - round(saturate(o) * 255.0));
    // Stay within a quarter code of the cut when rounding coverage to whole bytes.
    float3 need = (cut - 0.25) / max(input, 1.0);
    float alpha = ceil(saturate(max(need.r, max(need.g, need.b))) * 255.0) / 255.0;
    float3 premul = round(input * alpha) - cut;
    return float4(premul / 255.0, alpha);
}

// A capture of the band (our layer included) -> the live pixels under the layer. `layer` holds the layer exactly as
// presented (premultiplied, 0...1), so a capture is undone without recomputing it, and only pixels whose layer changes
// are rewritten. The window server blends to within 0.86 of a code, and taking the layer back out scales that by
// 1 / (1 - alpha): each estimate lands within k = round(0.9 / (1 - alpha)) codes of the truth (1 for the usual few %
// of coverage), so two estimates of a still pixel can differ by 2k. Differences up to that are noise: the estimate
// stays what the layer was made for, and no pair of estimates can keep replacing each other.
kernel void kupdate(texture2d<float, access::read> cap [[texture(0)]],
                    texture2d<float> gain [[texture(1)]],
                    texture2d<float, access::read_write> live [[texture(2)]],
                    texture2d<float, access::read_write> seen [[texture(3)]],
                    texture2d<float, access::read_write> layer [[texture(4)]],
                    constant Band &B [[buffer(0)]],
                    device atomic_uint *changed [[buffer(1)]],
                    uint2 t [[thread_position_in_grid]]) {
    uint2 p = t + B.offset;
    if (t.x >= B.extent.x || t.y >= B.extent.y || p.x >= B.size.x || p.y >= B.size.y) return;
    // Only a pixel that looks different from the capture it was last estimated from can need a new estimate. This
    // also covers pixels under something drawn above every window (the screen recording indicator), where our layer
    // never shows: their capture never changes, whatever the estimate.
    float3 shown = round(cap.read(p).rgb * 255.0);
    float4 last = seen.read(p);
    if (last.a > 0.5 && all(abs(shown - round(last.rgb * 255.0)) <= 1.0)) return;
    seen.write(float4(shown / 255.0, 1.0), p);
    float2 sp = float2(p) + 0.5 + B.origin;
    float3 g = gain.sample(lin, sp / B.screen).rgb;
    if (all(g >= 0.99999)) return; // no layer here, whatever is below
    float4 o = round(layer.read(p) * 255.0); // on screen, in codes
    float3 est = clamp(round((shown - o.rgb) * 255.0 / (255.0 - o.a)), 0.0, 255.0);
    float3 prev = round(live.read(p).rgb * 255.0);
    if (all(abs(est - prev) <= B.still * floor(0.9 * 255.0 / (255.0 - o.a) + 0.5) + 0.5)) return;
    live.write(float4(est / 255.0, 1.0), p);
    float4 n = overlay(est, g, sp);
    bool differs = any(round(n * 255.0) != o);
    if (differs) layer.write(n, p);
    if (simd_any(differs) && simd_is_first()) atomic_store_explicit(changed, 1u, memory_order_relaxed);
}

// A band's whole layer from its estimates (new gains).
kernel void klayer(texture2d<float> gain [[texture(1)]],
                   texture2d<float, access::read_write> live [[texture(2)]],
                   texture2d<float, access::read_write> layer [[texture(4)]],
                   constant Band &B [[buffer(0)]],
                   uint2 p [[thread_position_in_grid]]) {
    if (p.x >= B.size.x || p.y >= B.size.y) return;
    float2 sp = float2(p) + 0.5 + B.origin;
    layer.write(overlay(round(live.read(p).rgb * 255.0), gain.sample(lin, sp / B.screen).rgb, sp), p);
}

// A part of the layer onto the band's drawable. A compute pass, not a render pass: under a game or a render, a
// render pass of ours contends with theirs and costs them frames; compute runs beside them.
kernel void kcopy(texture2d<float, access::read> layer [[texture(4)]],
                  texture2d<float, access::write> out [[texture(5)]],
                  constant uint2 &offset [[buffer(0)]],
                  uint2 t [[thread_position_in_grid]]) {
    uint2 p = t + offset;
    if (p.x >= out.get_width() || p.y >= out.get_height()) return;
    out.write(layer.read(p), p);
}

// The same, in the pass that estimates: only if that pass changed the layer.
kernel void kcopyif(texture2d<float, access::read> layer [[texture(4)]],
                    texture2d<float, access::write> out [[texture(5)]],
                    constant uint2 &offset [[buffer(0)]],
                    device const uint *changed [[buffer(1)]],
                    uint2 t [[thread_position_in_grid]]) {
    if (changed[0] == 0) return;
    uint2 p = t + offset;
    if (p.x >= out.get_width() || p.y >= out.get_height()) return;
    out.write(layer.read(p), p);
}
"""

struct BandParams {
    var origin: SIMD2<Float>; var screen: SIMD2<Float>; var size: SIMD2<UInt32>; var still: Float; var pad: Float
    var offset = SIMD2<UInt32>(0, 0); var extent = SIMD2<UInt32>(0, 0)
}

// Where a band is: its window (points, Cocoa coordinates), its capture (points, from the display's top left) and
// its pixels on screen (from the top left). Top and bottom run the full width; left and right sit between them.
struct BandGeometry: Equatable {
    var frame: NSRect
    var source: CGRect
    var x, y, w, h: Int
}

func bandGeometry(screen f: NSRect, scale: CGFloat, widthPt: Double) -> [BandGeometry] {
    let W = f.width, H = f.height
    let wpx = max(1, min(Int((widthPt * scale).rounded()), Int(min(W, H) * scale / 2) - 1))
    let Wpx = Int((W * scale).rounded()), Hpx = Int((H * scale).rounded())
    let w = CGFloat(wpx) / scale
    return [
        BandGeometry(frame: NSRect(x: f.minX, y: f.maxY - w, width: W, height: w), source: CGRect(x: 0, y: 0, width: W, height: w),
                     x: 0, y: 0, w: Wpx, h: wpx),
        BandGeometry(frame: NSRect(x: f.minX, y: f.minY, width: W, height: w), source: CGRect(x: 0, y: H - w, width: W, height: w),
                     x: 0, y: Hpx - wpx, w: Wpx, h: wpx),
        BandGeometry(frame: NSRect(x: f.minX, y: f.minY + w, width: w, height: H - 2 * w), source: CGRect(x: 0, y: w, width: w, height: H - 2 * w),
                     x: 0, y: wpx, w: wpx, h: Hpx - 2 * wpx),
        BandGeometry(frame: NSRect(x: f.maxX - w, y: f.minY + w, width: w, height: H - 2 * w), source: CGRect(x: W - w, y: w, width: w, height: H - 2 * w),
                     x: Wpx - wpx, y: wpx, w: wpx, h: Hpx - 2 * wpx)
    ]
}

final class Band {
    let window: NSWindow
    let layer_ = CAMetalLayer() // the window's
    // frameQueue only:
    var geo: BandGeometry
    var live: MTLTexture?     // estimate of the pixels under the layer; the layer shown is overlay(live)
    var seen: MTLTexture?     // the last capture, to tell which pixels changed (alpha 0: none yet)
    var layer: MTLTexture?    // the layer as presented: overlay(live)
    var frame: CVMetalTexture? // newest capture
    var stream: SCStream?
    let flag: MTLBuffer
    // The capture only means something once our newest layer is in it: macOS shows a layer a frame or two after
    // it is presented, and an estimate made against the wrong layer is off by a few codes, enough to make the next
    // layer differ again. So captures wait for the layer's presentation.
    var seq = 0                  // layers presented
    var pendingSince: Double?    // the newest layer isn't on screen yet (host time it was presented)
    var shownAt = 0.0            // host time the newest layer reached the screen
    var frameTime = 0.0          // host time of the newest capture
    var waiting = false          // a capture arrived while the layer was pending
    // What changed since the last estimate, as the captures report it (band pixels). Only those parts are estimated
    // again; a full pass at most once a second while things change covers anything a report could have missed.
    var dirty: [CGRect] = []
    var dirtyAll = true
    var sweptAt = 0.0
    // A drawable keeps what it was last given, so a draw copies only the parts of the layer that changed since then:
    // the layer's versions, the parts each one changed (nil: all), and the version each drawable holds.
    var version = 0
    var changes: [(version: Int, parts: [CGRect]?)] = []
    var holds: [IOSurfaceID: Int] = [:]

    func addDirty(_ rects: [CGRect]?) {
        let bounds = CGRect(x: 0, y: 0, width: geo.w, height: geo.h)
        guard let rects else { dirtyAll = true; return }
        for r0 in rects where !r0.isEmpty {
            guard bounds.intersects(r0) else { dirtyAll = true; return } // not in the band's pixels: be safe
            let r = r0.integral.intersection(bounds)
            if dirty.contains(where: { $0.contains(r) }) { continue } // already due (a part changing every frame)
            dirty.removeAll { r.contains($0) }
            dirty.append(r)
        }
        // Many parts, or most of the band: one pass over what they span
        if dirty.count > 4 || dirty.reduce(0, { $0 + $1.width * $1.height }) > bounds.width * bounds.height / 2 {
            dirty = [dirty.reduce(dirty[0]) { $0.union($1) }]
        }
    }

    init(device: MTLDevice, screen: NSScreen, geo: BandGeometry) {
        self.geo = geo
        flag = device.makeBuffer(length: 4, options: .storageModeShared)!
        window = NSWindow(contentRect: geo.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.ignoresMouseEvents = true
        window.level = NSWindow.Level(rawValue: Int(CGShieldingWindowLevel()) - 1) // the lock screen stays on top
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        // Shareable on purpose: see the top of this file.
        let view = NSView(frame: NSRect(origin: .zero, size: geo.frame.size))
        view.wantsLayer = true
        view.autoresizingMask = [.width, .height]
        layer_.device = device
        layer_.pixelFormat = .bgra8Unorm
        layer_.colorspace = screen.colorSpace?.cgColorSpace ?? CGColorSpace(name: CGColorSpace.displayP3)
        layer_.isOpaque = false
        layer_.framebufferOnly = false // written by a compute pass
        layer_.contentsScale = screen.backingScaleFactor
        layer_.drawableSize = CGSize(width: geo.w, height: geo.h)
        view.layer = layer_
        window.contentView = view
    }
}

// MARK: captures -> estimates -> layers

final class Exact: NSObject, SCStreamOutput, SCStreamDelegate {
    let screen: NSScreen
    let device = MTLCreateSystemDefaultDevice()!
    let queue: MTLCommandQueue
    let update: MTLComputePipelineState
    let rebuild: MTLComputePipelineState
    let copy: MTLComputePipelineState
    let copyIf: MTLComputePipelineState
    var cache: CVMetalTextureCache?
    let pixelSize: CGSize
    let displayID: CGDirectDisplayID
    let captureColorSpace: CFString?
    let bands: [Band]
    let frameQueue = DispatchQueue(label: "edge-exact.frames", qos: .userInteractive)
    // frameQueue only:
    var gainTex: MTLTexture?
    var on = false
    var frames = 0
    var stats = [(frames: Int, draws: Int, area: Double)](repeating: (0, 0, 0), count: 4) // EXACT_STATS=1
    // main only:
    var state: State?
    var stateStamp: Date?
    var widthPt = 0.0
    var streams: [SCStream] = []

    init(screen: NSScreen, displayID: CGDirectDisplayID) {
        self.screen = screen
        self.displayID = displayID
        queue = device.makeCommandQueue()!
        let lib = try! device.makeLibrary(source: shaderSource, options: nil)
        update = try! device.makeComputePipelineState(function: lib.makeFunction(name: "kupdate")!)
        rebuild = try! device.makeComputePipelineState(function: lib.makeFunction(name: "klayer")!)
        copy = try! device.makeComputePipelineState(function: lib.makeFunction(name: "kcopy")!)
        copyIf = try! device.makeComputePipelineState(function: lib.makeFunction(name: "kcopyif")!)
        CVMetalTextureCacheCreate(nil, nil, device, nil, &cache)
        let f = screen.frame
        pixelSize = CGSize(width: f.width * screen.backingScaleFactor, height: f.height * screen.backingScaleFactor)
        captureColorSpace = screen.colorSpace?.cgColorSpace?.name // the display's own: the capture needs no conversion
        let device = self.device
        bands = bandGeometry(screen: f, scale: screen.backingScaleFactor, widthPt: 145).map { Band(device: device, screen: screen, geo: $0) }
        super.init()
    }

    func params(_ b: Band) -> BandParams {
        BandParams(origin: SIMD2(Float(b.geo.x), Float(b.geo.y)), screen: SIMD2(Float(pixelSize.width), Float(pixelSize.height)),
                   size: SIMD2(UInt32(b.geo.w), UInt32(b.geo.h)), still: 2, pad: 0, extent: SIMD2(UInt32(b.geo.w), UInt32(b.geo.h)))
    }

    // frameQueue: an estimate of all black, whose layer is fully transparent (as a band with nothing drawn yet),
    // and no capture seen yet
    func reset(_ b: Band) {
        func blank() -> MTLTexture {
            let td = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba8Unorm, width: b.geo.w, height: b.geo.h, mipmapped: false)
            td.usage = [.shaderRead, .shaderWrite]
            let t = device.makeTexture(descriptor: td)!
            let zeros = [UInt8](repeating: 0, count: b.geo.w * b.geo.h * 4)
            zeros.withUnsafeBytes {
                t.replace(region: MTLRegionMake2D(0, 0, b.geo.w, b.geo.h), mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: b.geo.w * 4)
            }
            return t
        }
        b.live = blank()
        b.seen = blank()
        b.layer = blank()
        b.dirty = []
        b.dirtyAll = true
        b.changes = []
        b.holds = [:]
    }

    func config(_ g: BandGeometry) -> SCStreamConfiguration {
        let c = SCStreamConfiguration()
        c.sourceRect = g.source
        c.width = g.w
        c.height = g.h
        // At most one capture every 2.5 refreshes. A band waits a frame or two for its new layer to show before it uses
        // a capture, so a capture of every refresh was mostly thrown away, and still cost the window server a copy each
        // time. Bands redraw as often either way. A change after a still spell comes at once, and the last frame of a
        // burst still arrives.
        c.minimumFrameInterval = CMTime(value: 5, timescale: CMTimeScale(2 * max(60, screen.maximumFramesPerSecond)))
        c.pixelFormat = kCVPixelFormatType_32BGRA
        if let name = captureColorSpace { c.colorSpaceName = name }
        c.showsCursor = false
        c.queueDepth = 4
        c.scalesToFit = false
        return c
    }

    // Main thread: EdgeTint's latest state.
    func pollState() {
        let stamp = (try? FileManager.default.attributesOfItem(atPath: statePath))?[.modificationDate] as? Date
        if stamp == stateStamp { return }
        stateStamp = stamp
        guard let s = readState() else { return }
        let old = state
        state = s
        var tex: MTLTexture?
        if old.map({ $0.W != s.W || $0.H != s.H || $0.w != s.w || $0.corner != s.corner || $0.compare != s.compare
            || $0.bandX != s.bandX || $0.bandW != s.bandW || $0.edges != s.edges }) ?? true {
            let m = gainMap(s)
            // Half floats: within 0.0005 of the gain, and they filter at full speed (32-bit floats don't)
            let td = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba16Float, width: m.w, height: m.h, mipmapped: false)
            td.usage = .shaderRead
            let t = device.makeTexture(descriptor: td)!
            // Swift Float16 is unavailable on Intel Macs. Convert interleaved channels
            // as a single row of samples, preserving the half-float Metal texture.
            var samples = m.data
            var halves = [UInt16](repeating: 0, count: samples.count)
            let converted = samples.withUnsafeMutableBytes { src in
                halves.withUnsafeMutableBytes { dst in
                    var input = vImage_Buffer(data: src.baseAddress, height: 1, width: UInt(src.count / 4), rowBytes: src.count)
                    var output = vImage_Buffer(data: dst.baseAddress, height: 1, width: input.width, rowBytes: dst.count)
                    return vImageConvert_PlanarFtoPlanar16F(&input, &output, 0)
                }
            }
            guard converted == kvImageNoError else { stateStamp = nil; state = old; return }
            halves.withUnsafeBytes {
                t.replace(region: MTLRegionMake2D(0, 0, m.w, m.h), mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: m.w * 8)
            }
            tex = t
            let w = reach(m, s)
            if w != widthPt { setWidth(w) }
        }
        let on = s.on
        frameQueue.async {
            let wasOn = self.on
            self.on = on
            if let tex { self.gainTex = tex }
            if !on {
                if wasOn { for b in self.bands { self.reset(b); self.draw(b) } } // clear, and assume clear
            } else if !wasOn {
                for b in self.bands { self.refreshIfCurrent(b) }
            } else if tex != nil {
                for b in self.bands { self.relayer(b) } // new gains for the same pixels
            }
        }
    }

    // Main thread: windows and captures follow the band width.
    func setWidth(_ w: Double) {
        widthPt = w
        let geo = bandGeometry(screen: screen.frame, scale: screen.backingScaleFactor, widthPt: w)
        for (b, g) in zip(bands, geo) {
            b.window.setFrame(g.frame, display: false)
            b.layer_.drawableSize = CGSize(width: g.w, height: g.h)
        }
        frameQueue.async {
            for (b, g) in zip(self.bands, geo) {
                if b.geo == g && b.live != nil { continue }
                b.geo = g
                b.frame = nil
                self.reset(b)
                self.draw(b)
            }
        }
        for (s, g) in zip(streams, geo) { s.updateConfiguration(config(g)) { _ in } }
    }

    // Off the main thread: no AppKit in here. All four captures run, or none.
    func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard await MainActor.run(body: { pairedScreen() != nil }),
              let display = content.displays.first(where: { $0.displayID == displayID }) else {
            throw NSError(domain: "edge-exact", code: 1, userInfo: [NSLocalizedDescriptionKey: "no display to capture"])
        }
        let filter = SCContentFilter(display: display, excludingWindows: []) // nothing left out: see the top of this file
        var started: [SCStream] = []
        do {
            for b in bands {
                let g = frameQueue.sync { b.geo }
                let s = SCStream(filter: filter, configuration: config(g), delegate: self)
                try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: frameQueue)
                frameQueue.sync { b.stream = s }
                try await s.startCapture()
                started.append(s)
            }
        } catch {
            for s in started { try? await s.stopCapture() }
            throw error
        }
        let list = started
        await MainActor.run { self.streams = list }
        writeStatus(["ok": true])
    }

    // Starts the captures, and keeps trying while there is nothing to capture (the display asleep, a screen being
    // set up). Only a missing permission ends the helper: EdgeTint asks again.
    func run() async {
        while true {
            do { try await start(); return } catch {
                if !CGPreflightScreenCaptureAccess() {
                    writeStatus(["ok": false, "permission": false])
                    await MainActor.run { quit(2) }
                    return
                }
                writeStatus(["ok": false, "waiting": true, "error": error.localizedDescription])
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    // Main thread: macOS stopped the captures (display sleep, a capture interrupted). Clear the layers, forget the
    // estimates, and start again.
    var restarting = false
    func restart(_ error: Error) {
        if restarting { return }
        restarting = true
        let old = streams
        streams = []
        writeStatus(["ok": false, "waiting": true, "error": error.localizedDescription])
        frameQueue.async {
            for b in self.bands { b.stream = nil; b.frame = nil; self.reset(b); self.draw(b) }
        }
        Task {
            for s in old { try? await s.stopCapture() }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            await self.run()
            await MainActor.run { self.restarting = false }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sb.isValid, let b = bands.first(where: { $0.stream === stream }),
              let info = (CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let pb = CMSampleBufferGetImageBuffer(sb), let cache,
              CVPixelBufferGetWidth(pb) == b.geo.w, CVPixelBufferGetHeight(pb) == b.geo.h else { return } // not one from before a resize
        var cvTex: CVMetalTexture?
        CVMetalTextureCacheCreateTextureFromImage(nil, cache, pb, nil, .bgra8Unorm, b.geo.w, b.geo.h, 0, &cvTex)
        guard let cvTex else { return }
        b.frame = cvTex
        b.frameTime = (info[.displayTime] as? UInt64).map(hostSeconds) ?? CACurrentMediaTime()
        let rects = (info[.dirtyRects] as? [NSDictionary])?.compactMap { CGRect(dictionaryRepresentation: $0) }
        if debugRects { print("band", bands.firstIndex { $0 === b }!, rects.map { $0.map { "\($0)" }.joined(separator: " ") } ?? "no rects") }
        b.addDirty(rects)
        if on { refreshIfCurrent(b) }
        if debugStats { stats[bands.firstIndex { $0 === b }!].frames += 1 }
        frames &+= 1
        if frames % 120 == 0 { CVMetalTextureCacheFlush(cache, 0) }
    }

    // frameQueue: refresh from the newest capture if it shows the newest layer.
    func refreshIfCurrent(_ b: Band) {
        if let since = b.pendingSince {
            if CACurrentMediaTime() - since < 0.25 { b.waiting = true; return }
            b.pendingSince = nil // never confirmed: carry on
        }
        if b.frameTime < b.shownAt - 0.002 { return } // composited before the newest layer was in
        refresh(b)
    }

    // frameQueue: a layer reached the screen
    func presented(_ b: Band, seq: Int, at t: Double) {
        guard seq == b.seq else { return } // a newer layer is on its way
        b.pendingSince = nil
        b.shownAt = t > 0 ? t : CACurrentMediaTime()
        if b.waiting && on {
            b.waiting = false
            refreshIfCurrent(b)
        }
    }

    // frameQueue: estimate what is under the band's layer from its newest capture; redraw the layer if it changes.
    func refresh(_ b: Band) {
        guard let frame = b.frame, let cap = CVMetalTextureGetTexture(frame), let gainTex, let live = b.live, let seen = b.seen,
              let layer = b.layer else { return }
        let now = CACurrentMediaTime()
        let all = CGRect(x: 0, y: 0, width: b.geo.w, height: b.geo.h)
        var parts = b.dirty
        if b.dirtyAll || now - b.sweptAt > 1 { parts = [all]; b.sweptAt = now }
        guard !parts.isEmpty, let cb = queue.makeCommandBuffer(), let enc = cb.makeComputeCommandEncoder() else { return }
        b.dirty = []
        b.dirtyAll = false
        b.flag.contents().storeBytes(of: 0, as: UInt32.self)
        enc.setComputePipelineState(update)
        enc.setTexture(cap, index: 0)
        enc.setTexture(gainTex, index: 1)
        enc.setTexture(live, index: 2)
        enc.setTexture(seen, index: 3)
        enc.setTexture(layer, index: 4)
        enc.setBuffer(b.flag, offset: 0, index: 1)
        for r in parts {
            var p = params(b)
            p.offset = SIMD2(UInt32(r.minX), UInt32(r.minY))
            p.extent = SIMD2(UInt32(r.width), UInt32(r.height))
            enc.setBytes(&p, length: MemoryLayout<BandParams>.stride, index: 0)
            enc.dispatchThreads(MTLSize(width: Int(r.width), height: Int(r.height), depth: 1), threadsPerThreadgroup: MTLSize(width: 16, height: 16, depth: 1))
        }
        // In the same submission, the next drawable gets what it lacks of the layer, should the layer change: every
        // submission of ours interrupts whatever else the GPU is doing.
        var target: CAMetalDrawable?
        if let d = b.layer_.nextDrawable(), d.texture.width == layer.width, d.texture.height == layer.height {
            let next = b.changes + [(version: b.version + 1, parts: Optional(parts))]
            enc.setComputePipelineState(copyIf)
            enc.setTexture(d.texture, index: 5)
            for r in missing(b, d, next, all) where !r.isEmpty {
                var offset = SIMD2<UInt32>(UInt32(r.minX), UInt32(r.minY))
                enc.setBytes(&offset, length: MemoryLayout<SIMD2<UInt32>>.stride, index: 0)
                enc.dispatchThreads(MTLSize(width: Int(r.width), height: Int(r.height), depth: 1), threadsPerThreadgroup: MTLSize(width: 16, height: 16, depth: 1))
            }
            target = d
        }
        enc.endEncoding()
        if debugStats { stats[bands.firstIndex { $0 === b }!].area += parts.reduce(0) { $0 + Double($1.width * $1.height) } / Double(all.width * all.height) }
        cb.commit()
        cb.waitUntilCompleted() // a fraction of a millisecond; tells whether there is anything to show
        guard b.flag.contents().load(as: UInt32.self) != 0 else { return } // the drawable goes back untouched
        if debugStats { stats[bands.firstIndex { $0 === b }!].draws += 1 }
        guard let target else { draw(b, parts: parts); return }
        record(b, parts)
        if let id = target.texture.iosurface.map(IOSurfaceGetID) { b.holds[id] = b.version }
        show(b, target, cb: nil)
    }

    // frameQueue: the whole layer again from the estimates, for new gains
    func relayer(_ b: Band) {
        guard let gainTex, let live = b.live, let layer = b.layer,
              let cb = queue.makeCommandBuffer(), let enc = cb.makeComputeCommandEncoder() else { return }
        enc.setComputePipelineState(rebuild)
        enc.setTexture(gainTex, index: 1)
        enc.setTexture(live, index: 2)
        enc.setTexture(layer, index: 4)
        var p = params(b)
        enc.setBytes(&p, length: MemoryLayout<BandParams>.stride, index: 0)
        enc.dispatchThreads(MTLSize(width: b.geo.w, height: b.geo.h, depth: 1), threadsPerThreadgroup: MTLSize(width: 16, height: 16, depth: 1))
        enc.endEncoding()
        cb.commit() // the copy in draw() follows on the same queue
        draw(b)
    }

    // frameQueue: a new version of the band's layer, changed in `parts` (nil: anywhere)
    func record(_ b: Band, _ parts: [CGRect]?) {
        b.version += 1
        b.changes.append((b.version, parts))
        if b.changes.count > 8 { b.changes.removeFirst() }
    }

    // What a drawable lacks of the layer as of the last of `changes`: everything, unless it holds a version whose later
    // changes are all known.
    func missing(_ b: Band, _ d: CAMetalDrawable, _ changes: [(version: Int, parts: [CGRect]?)], _ all: CGRect) -> [CGRect] {
        guard let id = d.texture.iosurface.map(IOSurfaceGetID), let held = b.holds[id], let first = changes.first,
              first.version <= held + 1 else { return [all] }
        var rects: [CGRect] = []
        for c in changes where c.version > held {
            guard let p = c.parts else { return [all] }
            rects += p
        }
        if rects.count > 8 || rects.reduce(0, { $0 + $1.width * $1.height }) > all.width * all.height / 2 {
            rects = [rects.reduce(rects[0]) { $0.union($1) }]
        }
        return rects
    }

    // frameQueue: present a drawable that holds the band's newest layer, with `cb` or on its own once that is done
    func show(_ b: Band, _ d: CAMetalDrawable, cb: MTLCommandBuffer?) {
        b.seq += 1
        let seq = b.seq
        b.pendingSince = CACurrentMediaTime()
        b.waiting = false
        d.addPresentedHandler { [weak self] d in
            let t = d.presentedTime
            self?.frameQueue.async { self?.presented(b, seq: seq, at: t) }
        }
        if let cb { cb.present(d) } else { d.present() }
    }

    // frameQueue: present the band's layer, which changed in `parts` (nil: anywhere)
    func draw(_ b: Band, parts: [CGRect]? = nil) {
        record(b, parts)
        guard let layer = b.layer, let drawable = b.layer_.nextDrawable(),
              drawable.texture.width == layer.width, drawable.texture.height == layer.height,
              let cb = queue.makeCommandBuffer(), let enc = cb.makeComputeCommandEncoder() else { return }
        let all = CGRect(x: 0, y: 0, width: layer.width, height: layer.height)
        let copy = missing(b, drawable, b.changes, all)
        if let id = drawable.texture.iosurface.map(IOSurfaceGetID) { b.holds[id] = b.version }
        enc.setComputePipelineState(self.copy)
        enc.setTexture(layer, index: 4)
        enc.setTexture(drawable.texture, index: 5)
        for r in copy where !r.isEmpty {
            var offset = SIMD2<UInt32>(UInt32(r.minX), UInt32(r.minY))
            enc.setBytes(&offset, length: MemoryLayout<SIMD2<UInt32>>.stride, index: 0)
            enc.dispatchThreads(MTLSize(width: Int(r.width), height: Int(r.height), depth: 1), threadsPerThreadgroup: MTLSize(width: 16, height: 16, depth: 1))
        }
        enc.endEncoding()
        show(b, drawable, cb: cb)
        cb.commit()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        DispatchQueue.main.async { self.restart(error) }
    }
}

// MARK: app

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

guard pairedScreen() != nil else { exit(0) }

if !CGPreflightScreenCaptureAccess() {
    _ = CGRequestScreenCaptureAccess() // asks once; EdgeTint starts this again until it's allowed
    writeStatus(["ok": false, "permission": false])
    exit(2)
}

guard let screen = pairedScreen() else { exit(0) }
let exact = Exact(screen: screen, displayID: requestedID)

// Ends the captures before exiting: a capture torn down by exit() mid-stream can interrupt another one.
func quit(_ code: Int32) {
    for b in exact.bands { b.window.orderOut(nil) }
    let streams = exact.streams
    exact.streams = []
    if streams.isEmpty { exit(code) }
    let group = DispatchGroup()
    for s in streams { group.enter(); s.stopCapture { _ in group.leave() } }
    group.notify(queue: .main) { exit(code) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { exit(code) } // don't hang on a stop that never completes
}

let signalSources = [SIGINT, SIGTERM].map { sig -> DispatchSourceSignal in
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { writeStatus(["ok": false, "stopped": true]); quit(0) }
    src.resume()
    return src
}

// A new screen size or arrangement needs new captures: quit, and EdgeTint starts a fresh helper.
// A new screen size or scale needs new bands: EdgeTint starts us again. Other changes (the Dock, a menu bar) don't.
let startScreen = (frame: exact.screen.frame, scale: exact.screen.backingScaleFactor)
NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { _ in
    if let now = pairedScreen(), now.frame == startScreen.frame, now.backingScaleFactor == startScreen.scale { return }
    writeStatus(["ok": false, "stopped": true])
    quit(0)
}

exact.pollState()
if exact.widthPt == 0 { exact.setWidth(145) } // no state yet: EdgeTint's default band until it writes one
Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { _ in exact.pollState() }
Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
    if getppid() != parentPID || pairedScreen() == nil { quit(0) } // EdgeTint is gone: don't leave the layers behind
}

for b in exact.bands { b.window.orderFrontRegardless() } // transparent until a band has something to correct
Task { await exact.run() }
if debugStats {
    Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
        exact.frameQueue.async {
            print("frames/draws/bands estimated per band (2 s):",
                  exact.stats.map { "\($0.frames)/\($0.draws)/" + String(format: "%.1f", $0.area) }.joined(separator: " "))
            exact.stats = [(frames: Int, draws: Int, area: Double)](repeating: (0, 0, 0), count: 4)
        }
    }
}
app.run()

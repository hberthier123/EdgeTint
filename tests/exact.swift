// From the project root: swift tests/exact.swift
// Exercise the shipped shaders offscreen, including the loop through the compositor: the capture shows our own
// layer, and the estimate has to take it back out. No display capture or running EdgeTint required.
import Foundation
import Metal

let source = try String(contentsOfFile: "packaging/edge-exact.swift", encoding: .utf8)
let marker = "let shaderSource = \"\"\"\n"
let metal = source.components(separatedBy: marker)[1].components(separatedBy: "\n\"\"\"")[0]
let gpu = MTLCreateSystemDefaultDevice()!
let library = try gpu.makeLibrary(source: metal, options: nil)
let update = try gpu.makeComputePipelineState(function: library.makeFunction(name: "kupdate")!)
let copy = try gpu.makeComputePipelineState(function: library.makeFunction(name: "kcopyif")!)

// Rows cover uncorrected pixels, white/gray, asymmetric colors and a stronger profile.
let gains: [SIMD4<Float>] = [[1,1,1,1], [0.96,1,0.98,1], [0.96,1,0.98,1], [1,0.83,0.7,1]]
let w = 256, h = gains.count
func texture(_ format: MTLPixelFormat, _ usage: MTLTextureUsage) -> MTLTexture {
    let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: format, width: w, height: h, mipmapped: false)
    d.storageMode = .shared
    d.usage = usage
    return gpu.makeTexture(descriptor: d)!
}
let cap = texture(.rgba8Unorm, .shaderRead)
let map = texture(.rgba16Float, .shaderRead) // as the helper's
let live = texture(.rgba8Unorm, [.shaderRead, .shaderWrite])
let seen = texture(.rgba8Unorm, [.shaderRead, .shaderWrite])
let held = texture(.rgba8Unorm, [.shaderRead, .shaderWrite]) // the layer as presented
let out = texture(.bgra8Unorm, .shaderWrite) // as the drawable
let region = MTLRegionMake2D(0, 0, w, h)
var pixels = [UInt8](), profile = [SIMD4<Float>]()
for y in gains.indices {
    for i in UInt8.min...UInt8.max {
        pixels += y == 2 ? [i, 255-i, i &* 7, 255] : [i, i, i, 255]
        profile.append(gains[y])
    }
}
profile.flatMap { [Float16($0.x), Float16($0.y), Float16($0.z), Float16($0.w)] }.withUnsafeBytes {
    map.replace(region: region, mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: w*8)
}
[UInt8](repeating: 0, count: w*h*4).withUnsafeBytes { live.replace(region: region, mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: w*4) }
let flag = gpu.makeBuffer(length: 4, options: .storageModeShared)!
struct Band { var origin: SIMD2<Float>; var screen: SIMD2<Float>; var size: SIMD2<UInt32>; var still: Float; var pad: Float
    var offset: SIMD2<UInt32>; var extent: SIMD2<UInt32> }
var band = Band(origin: .zero, screen: SIMD2(Float(w), Float(h)), size: SIMD2(UInt32(w), UInt32(h)), still: 2, pad: 0,
                offset: .zero, extent: SIMD2(UInt32(w), UInt32(h)))
let queue = gpu.makeCommandQueue()!

// One round, one pass as in the helper: capture -> estimate (and flag) -> the drawable, only if the layer changed.
// `part`: the columns a capture reports changed (the helper dispatches only those).
func round(_ shown: [UInt8], part: Range<Int>? = nil) -> (changed: Bool, layer: [UInt8]) {
    shown.withUnsafeBytes { cap.replace(region: region, mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: w*4) }
    flag.contents().storeBytes(of: 0, as: UInt32.self)
    let cb = queue.makeCommandBuffer()!
    let ce = cb.makeComputeCommandEncoder()!
    ce.setComputePipelineState(update)
    ce.setTexture(cap, index: 0); ce.setTexture(map, index: 1); ce.setTexture(live, index: 2); ce.setTexture(seen, index: 3); ce.setTexture(held, index: 4)
    let cols = part ?? 0..<w
    band.offset = SIMD2(UInt32(cols.lowerBound), 0)
    band.extent = SIMD2(UInt32(cols.count), UInt32(h))
    ce.setBytes(&band, length: MemoryLayout<Band>.stride, index: 0)
    ce.setBuffer(flag, offset: 0, index: 1)
    ce.dispatchThreads(MTLSize(width: cols.count, height: h, depth: 1), threadsPerThreadgroup: MTLSize(width: 16, height: 4, depth: 1))
    ce.setComputePipelineState(copy)
    ce.setTexture(out, index: 5)
    var origin = SIMD2<UInt32>(0, 0)
    ce.setBytes(&origin, length: MemoryLayout<SIMD2<UInt32>>.stride, index: 0)
    ce.dispatchThreads(MTLSize(width: w, height: h, depth: 1), threadsPerThreadgroup: MTLSize(width: 16, height: 4, depth: 1))
    ce.endEncoding()
    cb.commit()
    cb.waitUntilCompleted()
    precondition(cb.status == .completed)
    var layer = [UInt8](repeating: 0, count: w*h*4)
    out.getBytes(&layer, bytesPerRow: w*4, from: region, mipmapLevel: 0)
    return (flag.contents().load(as: UInt32.self) != 0, layer)
}
// The window server's source-over, off by up to `noise` codes as measured on screen (within 0.86).
func composite(_ layer: [UInt8], noise: Double, over desktop: [UInt8] = pixels) -> [UInt8] {
    var shown = desktop
    for i in 0..<(w*h) {
        let a = Double(layer[4*i+3])
        for c in 0..<3 {
            let v = Double(layer[4*i+2-c]) + Double(desktop[4*i+c]) * (255-a)/255 + noise * sin(Double(i*3+c))
            shown[4*i+c] = UInt8(max(0, min(255, v.rounded())))
        }
    }
    return shown
}

func linear(_ v: Double) -> Double { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
func encode(_ v: Double) -> Double { v <= 0.0031308 ? v * 12.92 : 1.055 * pow(v, 1 / 2.4) - 0.055 }
func check(_ layer: [UInt8], _ shown: [UInt8], desktop: [UInt8], noise: Double, exact: Bool) {
    for i in profile.indices {
        let a = Int(layer[4*i+3])
        if i < w { precondition(a == 0, "unchanged pixels must stay live") }
        for channel in 0..<3 {
            let p = Int(layer[4*i+2-channel])
            precondition(p <= a, "invalid premultiplied channel")
            let v = Double(desktop[4*i+channel])
            let target = 255 * encode(linear(v/255) * linear(Double(profile[i][channel])))
            let result = Double(shown[4*i+channel])
            // Coming from an old estimate, it may stop anywhere in the dead zone (2k codes, k as in the shader);
            // the layer damps that error by |(1 - alpha) - dT/dL|, at most 0.25 here, and rounds it once more.
            let k = (0.9 * 255 / (255 - Double(a)) + 0.5).rounded(.down)
            precondition(abs(result-target) <= 1.51 + noise + (exact ? 0 : 0.25 * 2 * k + 0.5), "incorrect gain at pixel \(i), channel \(channel): \(result) vs \(target) (noise \(noise), exact \(exact), desktop \(v), layer \(layer[4*i..<4*i+4]))")
            if exact && noise == 0 && (v == 0 || profile[i][channel] == 1) { precondition(result == v, "pixel \(i) channel \(channel): \(result) vs \(v), layer \(layer[4*i..<4*i+4])") }
        }
        if desktop[4*i] == 255 && desktop[4*i+1] == 255 && desktop[4*i+2] == 255 && (w..<3*w).contains(i) {
            precondition(a <= 11, "stale white layer would obscure motion at the edge")
        }
    }
}
for noise in [0.0, 0.85] {
    for t in [live, seen, held] {
        [UInt8](repeating: 0, count: w*h*4).withUnsafeBytes { t.replace(region: region, mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: w*4) }
    }
    var shown = pixels // nothing drawn yet: the capture is the desktop itself
    var rounds = 0, layer = [UInt8](repeating: 0, count: w*h*4), changed = true
    while changed {
        rounds += 1
        precondition(rounds <= 4, "the estimate must settle on a still screen (noise \(noise))")
        (changed, layer) = round(shown)
        shown = composite(layer, noise: noise)
    }
    check(layer, shown, desktop: pixels, noise: noise, exact: true)
    // The desktop under the layer changes (a window moves in): the layer follows within a few captures.
    let moved = pixels.enumerated().map { $0.offset % 4 == 3 ? $0.element : 255 - $0.element }
    shown = composite(layer, noise: noise, over: moved)
    var more = 0
    changed = true
    while changed {
        more += 1
        precondition(more <= 4, "the estimate must follow new content (noise \(noise))")
        (changed, layer) = round(shown)
        shown = composite(layer, noise: noise, over: moved)
    }
    // From an old estimate it may stop inside the dead zone: within tolerance, not exact.
    check(layer, shown, desktop: moved, noise: noise, exact: false)
    // Only columns 64..<128 change, and only they are dispatched: they follow, and nothing else moves.
    let part = 64..<128
    let patched = moved.enumerated().map { part.contains($0.offset / 4 % w) && $0.offset % 4 != 3 ? pixels[$0.offset] : $0.element }
    let before = layer
    shown = composite(layer, noise: noise, over: patched)
    var steps = 0
    changed = true
    while changed {
        steps += 1
        precondition(steps <= 4, "the estimate must follow a partial change (noise \(noise))")
        (changed, layer) = round(shown, part: part)
        shown = composite(layer, noise: noise, over: patched)
    }
    for i in 0..<(w*h) where !part.contains(i % w) { precondition(layer[4*i..<4*i+4] == before[4*i..<4*i+4], "pixel \(i) outside the part changed") }
    check(layer, shown, desktop: patched, noise: noise, exact: false)
    print("noise \(noise): settled after \(rounds) captures, followed new content in \(more), a partial change in \(steps)")
}
print("PASS: \(profile.count) Metal pixels through the capture loop: linear-light gains, black, live center and edge coverage")

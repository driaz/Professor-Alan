import Foundation

/// How the avatar video sits on screen.
///
/// Plain aspect-fill crops Runway's frame at the sides on a tall phone, which
/// cut off Alan's ears. Instead the video is scaled to `zoom` times its fill
/// size and pinned to the bottom of the screen. The strip left above his head
/// is painted with the colour of the video's own top edge, and the video's
/// top fades into it, so the screen still looks full.
enum Framing {
    /// Default zoom: 1 is plain aspect-fill; smaller shows more of the frame.
    static let defaultZoom = 0.82
    static let zoomRange = 0.6...1.0

    /// On-screen size of the video for a container and video aspect (width / height).
    static func videoSize(container: CGSize, aspect: Double, zoom: Double) -> CGSize {
        guard container.width > 0, container.height > 0, aspect > 0 else { return container }
        let fillHeight = max(Double(container.height), Double(container.width) / aspect)
        let h = fillHeight * min(max(zoom, zoomRange.lowerBound), zoomRange.upperBound)
        return CGSize(width: h * aspect, height: h)
    }
}

struct RGB: Equatable, Sendable {
    var r: Double
    var g: Double
    var b: Double

    func isClose(to o: RGB, within d: Double = 0.02) -> Bool {
        abs(r - o.r) <= d && abs(g - o.g) <= d && abs(b - o.b) <= d
    }
}

/// Average colour of the top corners of a 4:2:0 frame (NV12 or I420), 0...1.
/// `chroma(x, y)` returns the (Cb, Cr) pair at chroma-plane coordinates.
func topEdgeColor(
    luma: UnsafePointer<UInt8>, width: Int, height: Int, stride: Int,
    fullRange: Bool, rows fraction: Double = 0.03,
    chroma: (Int, Int) -> (UInt8, UInt8)
) -> RGB? {
    guard width > 1, height > 1 else { return nil }
    let rows = max(2, Int(Double(height) * fraction))
    let step = max(1, width / 64)
    var y = 0.0, cb = 0.0, cr = 0.0, n = 0.0
    for row in Swift.stride(from: 0, to: rows, by: 2) {
        // Outer fifth on each side only: his hair can reach the top edge in the middle.
        for x in Swift.stride(from: 0, to: width, by: step) where x < width / 5 || x >= width - width / 5 {
            y += Double(luma[row * stride + x])
            let (u, v) = chroma(x / 2, row / 2)
            cb += Double(u)
            cr += Double(v)
            n += 1
        }
    }
    guard n > 0 else { return nil }
    y /= n; cb = cb / n - 128; cr = cr / n - 128
    // BT.601.
    let yy = fullRange ? y : (y - 16) * 255 / 219
    let k = fullRange ? 1.0 : 255.0 / 224.0
    let r = yy + 1.402 * cr * k
    let g = yy - 0.344136 * cb * k - 0.714136 * cr * k
    let b = yy + 1.772 * cb * k
    func c(_ v: Double) -> Double { min(1, max(0, v / 255)) }
    return RGB(r: c(r), g: c(g), b: c(b))
}

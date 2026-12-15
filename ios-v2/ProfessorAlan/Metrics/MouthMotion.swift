import Foundation

/// Mouth box as fractions of the video frame. Same default as the smoke test;
/// adjust if Runway's frame puts Alan's mouth elsewhere.
struct Roi: Codable, Sendable, Equatable {
    var x = 0.44
    var y = 0.56
    var w = 0.12
    var h = 0.10
}

/// Pixel change inside the mouth box between consecutive frames, the same
/// measure the smoke test used: the box is sampled on a 48 x 32 luma grid and
/// the score is the mean absolute difference from the previous frame (0..255).
struct MouthMotion: Sendable {
    static let gridW = 48
    static let gridH = 32

    var roi = Roi()
    private var prev: [UInt8]?

    init(roi: Roi = Roi()) { self.roi = roi }

    /// Feed one frame's luma (Y) plane. Returns the motion score, or nil for
    /// the first frame.
    mutating func score(luma: UnsafePointer<UInt8>, width: Int, height: Int, stride: Int) -> Double? {
        guard width > 1, height > 1 else { return nil }
        let x0 = Int(roi.x * Double(width)), y0 = Int(roi.y * Double(height))
        let bw = max(2, Int(roi.w * Double(width))), bh = max(2, Int(roi.h * Double(height)))
        var gray = [UInt8](repeating: 0, count: Self.gridW * Self.gridH)
        for gy in 0..<Self.gridH {
            let y = min(height - 1, y0 + gy * bh / Self.gridH)
            let row = luma + y * stride
            for gx in 0..<Self.gridW {
                let x = min(width - 1, x0 + gx * bw / Self.gridW)
                gray[gy * Self.gridW + gx] = row[x]
            }
        }
        defer { prev = gray }
        guard let prev else { return nil }
        var diff = 0
        for i in gray.indices { diff += abs(Int(gray[i]) - Int(prev[i])) }
        return Double(diff) / Double(gray.count)
    }

    mutating func reset() { prev = nil }
}

/// Root-mean-square level of float samples (0..1).
func rmsLevel(_ samples: UnsafePointer<Float>, count: Int) -> Double {
    guard count > 0 else { return 0 }
    var sum: Float = 0
    for i in 0..<count { sum += samples[i] * samples[i] }
    return Double((sum / Float(count)).squareRoot())
}

/// Root-mean-square level of 16-bit samples, scaled to 0..1.
func rmsLevel(_ samples: UnsafePointer<Int16>, count: Int) -> Double {
    guard count > 0 else { return 0 }
    var sum: Double = 0
    for i in 0..<count {
        let s = Double(samples[i]) / 32768
        sum += s * s
    }
    return (sum / Double(count)).squareRoot()
}

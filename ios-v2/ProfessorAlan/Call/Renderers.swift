import AVFoundation
import CoreVideo
import Foundation
import LiveKit

/// Measures the level of each audio buffer LiveKit hands it (mic or avatar).
final class LevelRenderer: NSObject, AudioRenderer, @unchecked Sendable {
    private let onLevel: @Sendable (Double) -> Void

    init(onLevel: @escaping @Sendable (Double) -> Void) {
        self.onLevel = onLevel
    }

    func render(pcmBuffer: AVAudioPCMBuffer) {
        let n = Int(pcmBuffer.frameLength)
        if let f = pcmBuffer.floatChannelData {
            onLevel(rmsLevel(f[0], count: n))
        } else if let i = pcmBuffer.int16ChannelData {
            onLevel(rmsLevel(i[0], count: n))
        }
    }
}

/// Reads the luma plane of each avatar video frame for the mouth-motion probe.
/// It does not draw anything; the on-screen view is a separate renderer.
final class MotionRenderer: NSObject, VideoRenderer, @unchecked Sendable {
    private let probe: Probe
    /// Video size and top-edge colour, sampled every `infoEvery` frames, for the framing.
    private let onFrameInfo: @Sendable (_ width: Int, _ height: Int, _ edge: RGB?) -> Void
    private let infoEvery = 15
    private var frameCount = 0

    init(probe: Probe, onFrameInfo: @escaping @Sendable (_ width: Int, _ height: Int, _ edge: RGB?) -> Void) {
        self.probe = probe
        self.onFrameInfo = onFrameInfo
    }

    private func wantsInfo() -> Bool {
        defer { frameCount += 1 }
        return frameCount % infoEvery == 0
    }

    @MainActor var isAdaptiveStreamEnabled: Bool { false }
    @MainActor var adaptiveStreamSize: CGSize { .zero }

    func render(frame: VideoFrame) {
        if let cv = frame.buffer as? CVPixelVideoBuffer {
            readLuma(cv.pixelBuffer)
        } else if let i420 = frame.buffer as? I420VideoBuffer {
            readI420(i420)
        } else if let i420 = frame.toI420() {
            readI420(i420)
        }
    }

    private func readI420(_ b: I420VideoBuffer) {
        let w = Int(b.width), h = Int(b.height), sy = Int(b.strideY)
        probe.addFrame(luma: b.dataY, width: w, height: h, stride: sy)
        guard wantsInfo() else { return }
        let u = b.dataU, v = b.dataV, su = Int(b.strideU), sv = Int(b.strideV)
        let edge = topEdgeColor(luma: b.dataY, width: w, height: h, stride: sy, fullRange: false) { x, y in
            (u[y * su + x], v[y * sv + x])
        }
        onFrameInfo(w, h, edge)
    }

    private func readLuma(_ pb: CVPixelBuffer) {
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        let format = CVPixelBufferGetPixelFormatType(pb)
        switch format {
        case kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, kCVPixelFormatType_420YpCbCr8BiPlanarFullRange:
            guard let base = CVPixelBufferGetBaseAddressOfPlane(pb, 0) else { return }
            let luma = base.assumingMemoryBound(to: UInt8.self)
            let w = CVPixelBufferGetWidthOfPlane(pb, 0), h = CVPixelBufferGetHeightOfPlane(pb, 0)
            let stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 0)
            probe.addFrame(luma: luma, width: w, height: h, stride: stride)
            guard wantsInfo() else { return }
            var edge: RGB?
            if let cbase = CVPixelBufferGetBaseAddressOfPlane(pb, 1) {
                let c = cbase.assumingMemoryBound(to: UInt8.self)
                let cs = CVPixelBufferGetBytesPerRowOfPlane(pb, 1)
                edge = topEdgeColor(luma: luma, width: w, height: h, stride: stride,
                                    fullRange: format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange) { x, y in
                    (c[y * cs + x * 2], c[y * cs + x * 2 + 1])
                }
            }
            onFrameInfo(w, h, edge)
        case kCVPixelFormatType_32BGRA:
            // Rare for decoded video. Use the green channel as a luma stand-in:
            // only frame-to-frame change matters here.
            guard let base = CVPixelBufferGetBaseAddress(pb) else { return }
            let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
            let stride = CVPixelBufferGetBytesPerRow(pb)
            var green = [UInt8](repeating: 0, count: w * h)
            let src = base.assumingMemoryBound(to: UInt8.self)
            for y in 0..<h { for x in 0..<w { green[y * w + x] = src[y * stride + x * 4 + 1] } }
            green.withUnsafeBufferPointer { probe.addFrame(luma: $0.baseAddress!, width: w, height: h, stride: w) }
            if wantsInfo() {
                let px = src  // BGRA: average the top rows directly.
                var r = 0.0, g = 0.0, b = 0.0, n = 0.0
                for y in 0..<max(2, h * 3 / 100) { for x in Swift.stride(from: 0, to: w, by: max(1, w / 64)) where x < w / 5 || x >= w - w / 5 {
                    let o = y * stride + x * 4
                    b += Double(px[o]); g += Double(px[o + 1]); r += Double(px[o + 2]); n += 1
                } }
                onFrameInfo(w, h, n > 0 ? RGB(r: r / n / 255, g: g / n / 255, b: b / n / 255) : nil)
            }
        default:
            break
        }
    }
}

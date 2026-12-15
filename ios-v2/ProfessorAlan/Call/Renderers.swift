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

    init(probe: Probe) {
        self.probe = probe
    }

    @MainActor var isAdaptiveStreamEnabled: Bool { false }
    @MainActor var adaptiveStreamSize: CGSize { .zero }

    func render(frame: VideoFrame) {
        if let cv = frame.buffer as? CVPixelVideoBuffer {
            readLuma(cv.pixelBuffer)
        } else if let i420 = frame.buffer as? I420VideoBuffer {
            probe.addFrame(luma: i420.dataY, width: Int(i420.width), height: Int(i420.height), stride: Int(i420.strideY))
        } else if let i420 = frame.toI420() {
            probe.addFrame(luma: i420.dataY, width: Int(i420.width), height: Int(i420.height), stride: Int(i420.strideY))
        }
    }

    private func readLuma(_ pb: CVPixelBuffer) {
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        let format = CVPixelBufferGetPixelFormatType(pb)
        switch format {
        case kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, kCVPixelFormatType_420YpCbCr8BiPlanarFullRange:
            guard let base = CVPixelBufferGetBaseAddressOfPlane(pb, 0) else { return }
            probe.addFrame(
                luma: base.assumingMemoryBound(to: UInt8.self),
                width: CVPixelBufferGetWidthOfPlane(pb, 0),
                height: CVPixelBufferGetHeightOfPlane(pb, 0),
                stride: CVPixelBufferGetBytesPerRowOfPlane(pb, 0)
            )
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
        default:
            break
        }
    }
}

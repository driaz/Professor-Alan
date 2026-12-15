import Foundation

/// Latest mic, avatar and mouth-motion readings, for the live meters.
struct Levels: Sendable {
    var mic = 0.0
    var agent = 0.0
    var motion = 0.0
}

/// Records what the phone hears and sees during a call on one clock:
/// microphone level (after echo cancellation), avatar audio level, and mouth
/// motion per video frame. Called from audio and video threads, so all state
/// sits behind a lock.
final class Probe: @unchecked Sendable {
    private let lock = NSLock()
    private let t0 = ProcessInfo.processInfo.systemUptime
    private var log: CallLog
    private var motion = MouthMotion()
    private var sawFrame = false
    private var sawAgentAudio = false

    private var _mic = 0.0, _agent = 0.0, _motion = 0.0

    /// Latest levels, for the live meters.
    var levels: Levels {
        lock.withLock { Levels(mic: _mic, agent: _agent, motion: _motion) }
    }

    init(callId: String, headphones: Bool, device: String) {
        log = CallLog(
            id: callId,
            config: "unknown",
            headphones: headphones,
            startedAtISO: ISO8601DateFormatter().string(from: Date()),
            device: device
        )
    }

    /// Milliseconds since the call started.
    func now() -> Double { ((ProcessInfo.processInfo.systemUptime - t0) * 1000).rounded() }

    func mark(_ type: String, _ data: [String: String]? = nil) {
        let t = now()
        lock.withLock { log.events.append(TimelineEvent(t: t, type: type, data: data)) }
    }

    func update(_ body: (inout CallLog) -> Void) { lock.withLock { body(&log) } }

    func addMic(_ level: Double) {
        let t = now()
        lock.withLock {
            push(&log.samples.mic, t, level)
            _mic = level
        }
    }

    func addAgent(_ level: Double) {
        let t = now()
        var first = false
        lock.withLock {
            push(&log.samples.agent, t, level)
            _agent = level
            if !sawAgentAudio && level > 0.01 { sawAgentAudio = true; first = true }
        }
        if first { mark("first_agent_audio") }
    }

    /// One video frame's luma plane.
    func addFrame(luma: UnsafePointer<UInt8>, width: Int, height: Int, stride: Int) {
        let t = now()
        var first = false
        lock.withLock {
            if !sawFrame { sawFrame = true; first = true; log.videoSize = "\(width)x\(height)" }
            if let s = motion.score(luma: luma, width: width, height: height, stride: stride) {
                log.samples.motion.t.append(t)
                log.samples.motion.v.append((s * 100).rounded() / 100)
                _motion = s
            }
        }
        if first { mark("first_video_frame", ["w": "\(width)", "h": "\(height)"]) }
    }

    func snapshot() -> CallLog { lock.withLock { log } }

    private func push(_ s: inout Series, _ t: Double, _ v: Double) {
        s.t.append(t)
        s.v.append((v * 10000).rounded() / 10000)
    }
}

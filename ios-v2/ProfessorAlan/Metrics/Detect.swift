import Foundation

// Turn, latency and barge-in detection over a recorded call.
//
// A line-for-line port of the smoke test's smoke-test/lib/detect.ts, so the
// numbers the app shows match what tools/analyze.mjs reports for the same log.
// Pure Foundation, no UI: unit-testable anywhere Swift runs.
//
// All times are milliseconds since the call started.

struct Series: Codable, Sendable {
    var t: [Double] = []
    var v: [Double] = []
}

struct CallSamples: Codable, Sendable {
    /// Local microphone RMS (0..1), after echo cancellation.
    var mic = Series()
    /// Avatar audio RMS (0..1).
    var agent = Series()
    /// Mean absolute luma change inside the mouth box, one value per video frame.
    var motion = Series()
}

struct Segment: Equatable, Sendable {
    var start: Double
    var end: Double
}

struct Thresholds: Sendable {
    var mic: Double
    var agent: Double
    var motion: Double
    var motionBaseline: Double
}

struct Turn: Sendable {
    var index: Int
    /// When the user stopped speaking (end of last voiced mic segment).
    var userEnd: Double
    /// First avatar audio after that.
    var audioStart: Double
    /// First mouth movement after that, or nil if none was detected.
    var mouthStart: Double?
    var toAudioMs: Double
    var toMouthMs: Double?
    /// Positive means the mouth lags the sound.
    var mouthMinusAudioMs: Double?
    var replyMs: Double
}

struct BargeIn: Sendable {
    var userStart: Double
    var intoReplyMs: Double
    /// Time from the user starting to talk until avatar audio went quiet.
    var audioStopMs: Double
    /// Time from the user starting to talk until the mouth stopped, or nil.
    var mouthStopMs: Double?
    /// True if the avatar audio ended while the user was still speaking.
    var cutOff: Bool
}

struct Stat: Sendable {
    var n: Int
    var median: Double?
    var p90: Double?
    var min: Double?
    var max: Double?
}

struct Summary: Sendable {
    var toAudio: Stat
    var toMouth: Stat
    var mouthMinusAudio: Stat
    var bargeAudioStop: Stat
    var bargeMouthStop: Stat
}

struct Greeting: Sendable {
    var audioStart: Double
    var mouthStart: Double?
}

struct Analysis: Sendable {
    var thresholds: Thresholds
    var micSegments: [Segment]
    var agentSegments: [Segment]
    var motionSegments: [Segment]
    var greeting: Greeting?
    var turns: [Turn]
    var bargeIns: [BargeIn]
    /// Motion while the user talks, divided by idle motion while nobody talks.
    var listeningMotionRatio: Double?
    var summary: Summary
}

struct DetectOptions: Sendable {
    var micMergeGapMs: Double = 300
    var micMinSegmentMs: Double = 180
    var agentMergeGapMs: Double = 700
    var agentMinSegmentMs: Double = 150
    var motionMergeGapMs: Double = 350
    var motionMinSegmentMs: Double = 120
    var maxResponseMs: Double = 12000
    var bargeGraceMs: Double = 400
    var micFloor: Double = 0.012
    var agentFloor: Double = 0.006
    var motionFloor: Double = 1.5
}

enum Detect {
    static func quantile(_ values: [Double], _ q: Double) -> Double? {
        guard !values.isEmpty else { return nil }
        let s = values.sorted()
        let pos = Double(s.count - 1) * q
        let lo = Int(pos.rounded(.down))
        let hi = Int(pos.rounded(.up))
        return s[lo] + (s[hi] - s[lo]) * (pos - Double(lo))
    }

    static func stat(_ values: [Double?]) -> Stat {
        let v = values.compactMap { $0 }.filter(\.isFinite)
        return Stat(n: v.count, median: quantile(v, 0.5), p90: quantile(v, 0.9), min: v.min(), max: v.max())
    }

    /// Contiguous runs above `threshold`, short gaps bridged, short runs dropped.
    /// A run ends at the time of its last sample above threshold.
    static func segmentsAbove(_ s: Series, threshold: Double, mergeGapMs: Double, minSegmentMs: Double) -> [Segment] {
        var raw: [Segment] = []
        var cur: Segment?
        for i in s.t.indices {
            if s.v[i] > threshold {
                if cur != nil { cur!.end = s.t[i] } else { cur = Segment(start: s.t[i], end: s.t[i]) }
            } else if let c = cur {
                raw.append(c)
                cur = nil
            }
        }
        if let c = cur { raw.append(c) }

        var merged: [Segment] = []
        for seg in raw {
            if let last = merged.last, seg.start - last.end <= mergeGapMs {
                merged[merged.count - 1].end = seg.end
            } else {
                merged.append(seg)
            }
        }
        return merged.filter { $0.end - $0.start >= minSegmentMs }
    }

    private static func inAny(_ t: Double, _ segs: [Segment], pad: Double = 0) -> Bool {
        segs.contains { t >= $0.start - pad && t <= $0.end + pad }
    }

    static func thresholds(_ samples: CallSamples, _ o: DetectOptions) -> Thresholds {
        let mic = max(o.micFloor, (quantile(samples.mic.v, 0.2) ?? 0) * 4)
        let agent = max(o.agentFloor, (quantile(samples.agent.v, 0.2) ?? 0) * 4)

        // Mouth baseline: motion while the avatar is not making sound.
        let agentSegs = segmentsAbove(samples.agent, threshold: agent, mergeGapMs: o.agentMergeGapMs, minSegmentMs: o.agentMinSegmentMs)
        var quiet: [Double] = []
        for i in samples.motion.t.indices where !inAny(samples.motion.t[i], agentSegs, pad: 400) {
            quiet.append(samples.motion.v[i])
        }
        let base = quantile(quiet.count > 20 ? quiet : samples.motion.v, 0.5) ?? 0
        let mad = quantile(quiet.map { abs($0 - base) }, 0.5) ?? 0
        let motion = max(o.motionFloor, base + 6 * mad, base * 1.8)
        return Thresholds(mic: mic, agent: agent, motion: motion, motionBaseline: base)
    }

    static func analyze(_ samples: CallSamples, options o: DetectOptions = DetectOptions()) -> Analysis {
        let th = thresholds(samples, o)
        let micSegs = segmentsAbove(samples.mic, threshold: th.mic, mergeGapMs: o.micMergeGapMs, minSegmentMs: o.micMinSegmentMs)
        let agentSegs = segmentsAbove(samples.agent, threshold: th.agent, mergeGapMs: o.agentMergeGapMs, minSegmentMs: o.agentMinSegmentMs)
        let motionSegs = segmentsAbove(samples.motion, threshold: th.motion, mergeGapMs: o.motionMergeGapMs, minSegmentMs: o.motionMinSegmentMs)

        var turns: [Turn] = []
        var greeting: Greeting?
        var prevAgentEnd = -Double.infinity

        for a in agentSegs {
            // Latest user segment that ended before this audio and after the previous reply ended.
            var user: Segment?
            for m in micSegs where m.end <= a.start && m.end > prevAgentEnd {
                if user == nil || m.end > user!.end { user = m }
            }
            let after = user?.end ?? (a.start - 1500)
            let mouth = motionSegs.first { $0.start >= after && $0.start <= a.start + 3000 }
            if user == nil && turns.isEmpty && greeting == nil {
                greeting = Greeting(audioStart: a.start, mouthStart: mouth?.start)
            } else if let user, a.start - user.end <= o.maxResponseMs {
                let mouthStart = mouth?.start
                turns.append(Turn(
                    index: turns.count + 1,
                    userEnd: user.end,
                    audioStart: a.start,
                    mouthStart: mouthStart,
                    toAudioMs: a.start - user.end,
                    toMouthMs: mouthStart.map { $0 - user.end },
                    mouthMinusAudioMs: mouthStart.map { $0 - a.start },
                    replyMs: a.end - a.start
                ))
            }
            prevAgentEnd = a.end
        }

        var bargeIns: [BargeIn] = []
        for m in micSegs {
            guard let a = agentSegs.first(where: { m.start > $0.start + o.bargeGraceMs && m.start < $0.end }) else { continue }
            let mouth = motionSegs.first { $0.start <= m.start && $0.end >= m.start }
            bargeIns.append(BargeIn(
                userStart: m.start,
                intoReplyMs: m.start - a.start,
                audioStopMs: a.end - m.start,
                mouthStopMs: mouth.map { max(0, $0.end - m.start) },
                cutOff: a.end <= m.end + 200
            ))
        }

        // Does the avatar move while it listens? Mouth-box motion during user
        // speech compared with motion while nobody talks.
        var whileListening: [Double] = []
        var idle: [Double] = []
        for i in samples.motion.t.indices {
            let t = samples.motion.t[i]
            if inAny(t, agentSegs, pad: 400) { continue }
            if inAny(t, micSegs) { whileListening.append(samples.motion.v[i]) } else { idle.append(samples.motion.v[i]) }
        }
        var ratio: Double?
        if let lm = quantile(whileListening, 0.5), let im = quantile(idle, 0.5), im > 0 { ratio = lm / im }

        return Analysis(
            thresholds: th,
            micSegments: micSegs,
            agentSegments: agentSegs,
            motionSegments: motionSegs,
            greeting: greeting,
            turns: turns,
            bargeIns: bargeIns,
            listeningMotionRatio: ratio,
            summary: Summary(
                toAudio: stat(turns.map(\.toAudioMs)),
                toMouth: stat(turns.map(\.toMouthMs)),
                mouthMinusAudio: stat(turns.map(\.mouthMinusAudioMs)),
                bargeAudioStop: stat(bargeIns.map(\.audioStopMs)),
                bargeMouthStop: stat(bargeIns.map(\.mouthStopMs))
            )
        )
    }
}

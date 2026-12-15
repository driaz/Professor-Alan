// Checks the app's UI-free logic (detector, mouth motion, probe, backend JSON)
// without Xcode or a device. Run: tools/check-swift.sh
// It writes a synthetic call log; check-swift.sh then runs tools/analyze.mjs on
// it so the Swift and JS detectors can be compared.

import Foundation

func check(_ c: Bool, _ m: String) { if !c { print("FAIL:", m); exit(1) } else { print("ok:", m) } }

// Synthetic call: 10 ms audio ticks, 40 ms video frames.
var log = CallLog(id: "synthetic", config: "claude-sonnet-5-5", headphones: false, startedAtISO: "2026-12-15T00:00:00Z", device: "test")
func loud(_ t: Double, _ spans: [(Double, Double)]) -> Bool { spans.contains { t >= $0.0 && t <= $0.1 } }
let micSpans: [(Double, Double)] = [(4000, 5000), (9500, 10600)]          // user turn, then barge-in
let agentSpans: [(Double, Double)] = [(1000, 2500), (6300, 8000), (8800, 10000)] // greeting, reply, reply interrupted
let mouthSpans: [(Double, Double)] = [(1150, 2550), (6450, 8050), (8950, 10150)]
var seed: UInt64 = 42
func noise() -> Double { seed = seed &* 6364136223846793005 &+ 1442695040888963407; return Double(seed >> 40) / Double(1 << 24) }
for k in 0..<1300 {
    let t = Double(k * 10)
    log.samples.mic.t.append(t); log.samples.mic.v.append(loud(t, micSpans) ? 0.08 + 0.02 * noise() : 0.002 * noise())
    log.samples.agent.t.append(t); log.samples.agent.v.append(loud(t, agentSpans) ? 0.1 + 0.02 * noise() : 0.001 * noise())
}
for k in 0..<325 {
    let t = Double(k * 40)
    log.samples.motion.t.append(t); log.samples.motion.v.append(loud(t, mouthSpans) ? 6 + noise() : 0.5 + 0.3 * noise())
}
log.events = [TimelineEvent(t: 0, type: "start"), TimelineEvent(t: 1100, type: "session_ready"), TimelineEvent(t: 1500, type: "first_video_frame")]
log.endReason = "end_button"; log.endedAt = 13000

let a = Detect.analyze(log.samples)
check(a.turns.count == 1, "one turn")
check(abs(a.turns[0].toAudioMs - 1300) <= 20, "toAudio ≈ 1.3 s (\(a.turns[0].toAudioMs))")
check(abs((a.turns[0].toMouthMs ?? 0) - 1440) <= 50, "toMouth ≈ 1.44 s (\(a.turns[0].toMouthMs ?? -1))")
check(a.bargeIns.count == 1, "one barge-in")
check(abs(a.bargeIns[0].audioStopMs - 500) <= 20, "barge audio stop ≈ 0.5 s (\(a.bargeIns[0].audioStopMs))")
check(a.greeting != nil, "greeting found")

let data = try! CallLogFile(calls: [log]).encoded()
try! data.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
let s = a.summary
print("SWIFT", [s.toAudio.median, s.toMouth.median, s.mouthMinusAudio.median, s.bargeAudioStop.median, s.bargeMouthStop.median, a.listeningMotionRatio].map { $0.map { String(format: "%.3f", $0) } ?? "nil" }.joined(separator: " "))

// Mouth motion on a synthetic 64x48 luma plane.
var mm = MouthMotion(roi: Roi(x: 0, y: 0, w: 1, h: 1))
var plane = [UInt8](repeating: 100, count: 64 * 48)
let first = plane.withUnsafeBufferPointer { mm.score(luma: $0.baseAddress!, width: 64, height: 48, stride: 64) }
check(first == nil, "first frame has no score")
plane = plane.map { _ in 110 }
let second = plane.withUnsafeBufferPointer { mm.score(luma: $0.baseAddress!, width: 64, height: 48, stride: 64) }
check(second == 10, "uniform +10 luma gives score 10")

// Backend JSON shapes.
let poll = try! JSONDecoder().decode(Backend.PollResponse.self, from: Data(#"{"status":"READY","livekit":{"url":"wss://x","token":"t","roomName":"r"}}"#.utf8))
check(poll.livekit?.token == "t", "poll decodes credentials")
let st = try! JSONDecoder().decode(Backend.StartResponse.self, from: Data(#"{"sessionId":"abc","llm":"claude-opus-5-5","maxSeconds":300,"maxDurationApplied":true,"server":{"a":1}}"#.utf8))
check(st.sessionId == "abc" && st.maxSeconds == 300, "start decodes")

// Probe thread safety smoke: concurrent writers.
let probe = Probe(callId: "p", headphones: false, device: "test")
DispatchQueue.concurrentPerform(iterations: 2000) { i in
    if i % 2 == 0 { probe.addMic(0.1) } else { probe.addAgent(0.1) }
}
let snap = probe.snapshot()
check(snap.samples.mic.v.count == 1000 && snap.samples.agent.v.count == 1000, "probe keeps all concurrent samples")
check(snap.events.contains { $0.type == "first_agent_audio" }, "first_agent_audio marked once")
let lv = probe.levels
check(lv.mic == 0.1 && lv.agent == 0.1, "levels report latest readings")
let none: Probe? = nil
check((none?.levels ?? Levels()).mic == 0, "levels fallback has labels")
print("ALL OK")

// Framing: zoom 1 is aspect-fill; zoom < 1 shrinks from the fill size.
let phone = CGSize(width: 390, height: 844)
let fill = Framing.videoSize(container: phone, aspect: 1, zoom: 1)
check(fill.width == 844 && fill.height == 844, "square video fills a tall phone by height")
let out = Framing.videoSize(container: phone, aspect: 1, zoom: 0.82)
check(abs(out.height - 692.08) < 0.01, "zoom 0.82 shrinks it to 82%")
let wide = Framing.videoSize(container: CGSize(width: 1000, height: 400), aspect: 1, zoom: 1)
check(wide.width == 1000, "a wide container fills by width")

// Top edge colour of a flat cream NV12-style frame (Y=226, Cb=120, Cr=136, video range).
var ly = [UInt8](repeating: 226, count: 64 * 64)
let col = ly.withUnsafeBufferPointer { p in
    topEdgeColor(luma: p.baseAddress!, width: 64, height: 64, stride: 64, fullRange: false) { _, _ in (120, 136) }
}!
check(col.r > col.g && col.g > col.b && col.r > 0.9, "cream comes out warm and light (\(col))")
// Dark hair in the middle of the top edge must not darken the backdrop.
for row in 0..<4 { for x in 20..<44 { ly[row * 64 + x] = 40 } }
let col2 = ly.withUnsafeBufferPointer { p in
    topEdgeColor(luma: p.baseAddress!, width: 64, height: 64, stride: 64, fullRange: false) { _, _ in (120, 136) }
}!
check(col2 == col, "hair in the middle of the top edge is ignored")
print("FRAMING OK")

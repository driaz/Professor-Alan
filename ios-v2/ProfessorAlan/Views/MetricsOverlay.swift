import SwiftUI

/// Timing panel (long-press to open). Recomputes once a second from the live
/// probe with the same detector as tools/analyze.mjs, so these numbers match
/// the offline report for the same call.
struct MetricsOverlay: View {
    let call: CallController
    let close: () -> Void
    @State private var shareURL: URL?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            let log = call.probe?.snapshot()
            let a = log.map { Detect.analyze($0.samples) }
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    header(log)
                    if let log, let a {
                        startup(log, a)
                        turns(a)
                        bargeIns(a)
                        levels()
                    } else {
                        Text("No call yet.").foregroundStyle(.secondary)
                    }
                    actions()
                }
                .padding(16)
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.white)
            .frame(maxWidth: 360, maxHeight: 520)
            .background(.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 16))
            .padding(.top, 50)
            .frame(maxHeight: .infinity, alignment: .top)
        }
    }

    @ViewBuilder private func header(_ log: CallLog?) -> some View {
        HStack {
            Text("Timing").font(.headline)
            Spacer()
            Button("Close", action: close).font(.caption.weight(.semibold))
        }
        row("Phase", "\(call.phase)")
        row("LLM", call.llm ?? log?.config ?? "–")
        row("Headphones", log.map { $0.headphones ? "yes" : "no (speaker)" } ?? "–")
        row("Video", log?.videoSize ?? "–")
    }

    @ViewBuilder private func startup(_ log: CallLog, _ a: Analysis) -> some View {
        section("Start-up (from launch)")
        row("Runway ready", ms(event(log, "session_ready")))
        row("First video frame", ms(event(log, "first_video_frame")))
        row("Greeting audio", ms(a.greeting?.audioStart))
        row("Greeting mouth", ms(a.greeting?.mouthStart))
    }

    @ViewBuilder private func turns(_ a: Analysis) -> some View {
        section("You stop → Alan (n=\(a.turns.count))")
        row("To first audio  med / p90", pair(a.summary.toAudio))
        row("To mouth moving med / p90", pair(a.summary.toMouth))
        row("Mouth minus audio med", ms(a.summary.mouthMinusAudio.median))
        if let t = a.turns.last {
            row("Last turn audio / mouth", "\(ms(t.toAudioMs)) / \(ms(t.toMouthMs))")
        }
    }

    @ViewBuilder private func bargeIns(_ a: Analysis) -> some View {
        section("Barge-in (n=\(a.bargeIns.count))")
        row("Audio stops     med / p90", pair(a.summary.bargeAudioStop))
        row("Mouth stops     med / p90", pair(a.summary.bargeMouthStop))
        row("Listening motion ratio", a.listeningMotionRatio.map { String(format: "%.2f", $0) } ?? "–")
    }

    @ViewBuilder private func levels() -> some View {
        let l = call.probe?.levels ?? (0, 0, 0)
        section("Live levels")
        meter("Mic", l.mic * 8)
        meter("Alan", l.agent * 8)
        meter("Mouth", l.motion / 10)
    }

    @ViewBuilder private func actions() -> some View {
        HStack {
            Button("Flag moment") { call.flag() }
            Spacer()
            if let url = shareURL {
                ShareLink(item: url) { Text("Share log") }
            } else {
                Button("Prepare log (\(call.finishedLogs.count + (call.phase.isActive ? 1 : 0)) calls)") {
                    var logs = call.finishedLogs
                    if call.phase.isActive, let live = call.probe?.snapshot() { logs.append(live) }
                    shareURL = CallLogStore.exportFile(logs)
                }
            }
        }
        .font(.caption.weight(.semibold))
        .padding(.top, 6)
    }

    // MARK: - Bits

    private func section(_ title: String) -> some View {
        Text(title).font(.caption.weight(.bold)).foregroundStyle(.white.opacity(0.7)).padding(.top, 6)
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack { Text(label); Spacer(); Text(value).fontWeight(.semibold) }
    }

    private func meter(_ label: String, _ v: Double) -> some View {
        HStack {
            Text(label).frame(width: 44, alignment: .leading)
            GeometryReader { g in
                Capsule().fill(.white.opacity(0.15))
                    .overlay(alignment: .leading) {
                        Capsule().fill(.green).frame(width: g.size.width * min(1, max(0, v)))
                    }
            }
            .frame(height: 6)
        }
    }

    private func event(_ log: CallLog, _ type: String) -> Double? {
        log.events.first { $0.type == type }?.t
    }

    private func ms(_ v: Double?) -> String {
        guard let v else { return "–" }
        return String(format: "%.2f s", v / 1000)
    }

    private func pair(_ s: Stat) -> String { "\(ms(s.median)) / \(ms(s.p90))" }
}

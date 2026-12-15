import AVFoundation
import LiveKit
import SwiftUI

/// The whole app is one screen: Alan, full bleed. It opens on his portrait
/// (the same image as the system launch screen, so there is no visible jump),
/// starts the call at once, and cross-fades to the live avatar when the first
/// video frame is on screen.
struct RootView: View {
    @Bindable var call: CallController
    @Environment(\.scenePhase) private var scenePhase
    @State private var showMetrics = false
    @State private var startedOnce = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            if let track = call.avatarVideo {
                AvatarStage(
                    track: track,
                    isRendering: $call.isVideoRendering,
                    aspect: call.videoAspect,
                    backdrop: call.backdrop
                )
            }

            Image("AlanPortrait")
                .resizable()
                .scaledToFill()
                .ignoresSafeArea()
                .opacity(call.isVideoRendering ? 0 : 1)
                .animation(.easeOut(duration: 0.5), value: call.isVideoRendering)
                .allowsHitTesting(false)

            StatusOverlay(call: call)

            if showMetrics {
                MetricsOverlay(call: call, close: { showMetrics = false })
                    .transition(.opacity)
            }
        }
        // Long-press anywhere for the timing panel.
        .onLongPressGesture(minimumDuration: 0.7) {
            withAnimation { showMetrics.toggle() }
        }
        .task {
            guard !startedOnce else { return }
            startedOnce = true
            await startWithMic()
        }
        .onChange(of: scenePhase) { _, newPhase in
            switch newPhase {
            case .background:
                // Runway bills while a session runs: never leave one open behind us.
                call.end(reason: "background")
            case .active:
                if case .ended(reason: "background") = call.phase {
                    Task { await startWithMic() }
                }
            default:
                break
            }
        }
    }

    private func startWithMic() async {
        if await AVAudioApplication.requestRecordPermission() {
            call.start()
        } else {
            call.micDenied()
        }
    }
}

/// Status while connecting, the in-call controls, and the end screen.
private struct StatusOverlay: View {
    let call: CallController

    var body: some View {
        VStack {
            HStack {
                Spacer()
                if call.phase == .live, let endsAt = call.endsAt {
                    TimeLeft(endsAt: endsAt)
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)

            Spacer()

            switch call.phase {
            case .idle, .starting, .connecting:
                Caption(text: "Professor Alan is coming to the board…", spinner: true)
            case .live:
                if call.isVideoRendering {
                    CallControls(call: call)
                } else {
                    Caption(text: "Almost there…", spinner: true)
                }
            case .ending:
                Caption(text: "Saying goodbye…", spinner: true)
            case .ended:
                StartButton(title: "Talk to Professor Alan", call: call)
            case .failed(let message):
                VStack(spacing: 14) {
                    Text(message)
                        .font(.footnote)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(.white.opacity(0.9))
                        .padding(.horizontal, 28)
                    StartButton(title: "Try again", call: call)
                }
            }
        }
        .padding(.bottom, 28)
        .background(alignment: .bottom) {
            LinearGradient(colors: [.clear, .black.opacity(0.55)], startPoint: .top, endPoint: .bottom)
                .frame(height: 220)
                .ignoresSafeArea()
                .allowsHitTesting(false)
        }
    }
}

private struct Caption: View {
    let text: String
    var spinner = false

    var body: some View {
        HStack(spacing: 10) {
            if spinner { ProgressView().tint(.white) }
            Text(text).font(.callout.weight(.medium))
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .background(.ultraThinMaterial, in: Capsule())
    }
}

private struct StartButton: View {
    let title: String
    let call: CallController

    var body: some View {
        Button {
            Task {
                if await AVAudioApplication.requestRecordPermission() { call.start() } else { call.micDenied() }
            }
        } label: {
            Text(title)
                .font(.headline)
                .foregroundStyle(.white)
                .padding(.horizontal, 26)
                .padding(.vertical, 14)
                .background(.ultraThinMaterial, in: Capsule())
        }
    }
}

/// Two small buttons, low on the screen, out of Alan's way.
private struct CallControls: View {
    let call: CallController

    var body: some View {
        HStack(spacing: 28) {
            Button(action: call.toggleMute) {
                Image(systemName: call.isMuted ? "mic.slash.fill" : "mic.fill")
                    .font(.title3)
                    .foregroundStyle(.white)
                    .frame(width: 56, height: 56)
                    .background(.ultraThinMaterial, in: Circle())
            }
            .accessibilityLabel(call.isMuted ? "Unmute" : "Mute")

            Button {
                call.end(reason: "end_button")
            } label: {
                Image(systemName: "phone.down.fill")
                    .font(.title3)
                    .foregroundStyle(.white)
                    .frame(width: 56, height: 56)
                    .background(Color.red.opacity(0.85), in: Circle())
            }
            .accessibilityLabel("End call")
        }
    }
}

/// Shows only in the last minute, so the 5-minute session cap is no surprise.
private struct TimeLeft: View {
    let endsAt: Date

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            let left = Int(endsAt.timeIntervalSince(ctx.date).rounded())
            if left <= 60 {
                Text("\(max(0, left)) s left")
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(.ultraThinMaterial, in: Capsule())
            }
        }
    }
}

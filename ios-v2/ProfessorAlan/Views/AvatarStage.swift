import LiveKit
import SwiftUI

/// Full-screen avatar, zoomed out from plain aspect-fill so Alan's ears and
/// shoulders stay in frame (see `Framing`). The video sits on the bottom edge;
/// above it, the video's own top-edge colour fills the screen and the video's
/// top fades into it. Pinch to adjust the zoom; it is remembered.
struct AvatarStage: View {
    let track: VideoTrack
    @Binding var isRendering: Bool
    let aspect: Double?
    let backdrop: RGB?

    @AppStorage("avatarZoom") private var zoom = Framing.defaultZoom
    @State private var pinchStart: Double?

    var body: some View {
        GeometryReader { g in
            let size = Framing.videoSize(container: g.size, aspect: aspect ?? Double(g.size.width / max(g.size.height, 1)), zoom: aspect == nil ? 1 : zoom)
            ZStack(alignment: .bottom) {
                backdropColor
                SwiftUIVideoView(track, layoutMode: .fill, isRendering: $isRendering)
                    .frame(width: size.width, height: size.height)
                    .mask {
                        LinearGradient(
                            stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.04), .init(color: .black, location: 1)],
                            startPoint: .top, endPoint: .bottom
                        )
                    }
            }
            .frame(width: g.size.width, height: g.size.height)
            .clipped()
            .animation(.easeOut(duration: 0.25), value: aspect)
            .contentShape(Rectangle())
            .gesture(
                MagnifyGesture()
                    .onChanged { v in
                        let start = pinchStart ?? zoom
                        pinchStart = start
                        zoom = min(max(start * v.magnification, Framing.zoomRange.lowerBound), Framing.zoomRange.upperBound)
                    }
                    .onEnded { _ in pinchStart = nil }
            )
        }
        .ignoresSafeArea()
    }

    private var backdropColor: Color {
        guard let b = backdrop else { return Color(red: 0.95, green: 0.92, blue: 0.87) }
        return Color(red: b.r, green: b.g, blue: b.b)
    }
}

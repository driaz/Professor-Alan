import SwiftUI

@main
struct ProfessorAlanApp: App {
    @State private var call = CallController()

    var body: some Scene {
        WindowGroup {
            RootView(call: call)
                .preferredColorScheme(.dark)
                .statusBarHidden()
                .persistentSystemOverlays(.hidden)
        }
    }
}

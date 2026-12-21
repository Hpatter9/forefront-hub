import SwiftUI

/// Keystone for iPhone: the Keystone screens (Talk, My day, Jobs, the job page...) with room measuring built in.
/// Everything the page asks the phone for comes through `Shell`; the native screens slide up over it.
@main
struct KeystoneApp: App {
  @StateObject private var shell = Shell()
  @State private var scanning: ScanRequest?

  var body: some Scene {
    WindowGroup {
      WebShellView(web: shell.web)
        .background(Color(uiColor: Shell.background).ignoresSafeArea())
        .tint(Color(red: 0.05, green: 0.36, blue: 0.75))
        // Measure rooms for a job (or the scans not on a job yet).
        .fullScreenCover(item: $shell.scanRequest, onDismiss: { shell.scanDismissed(scanning); scanning = nil }) { req in
          ScanFlow(job: req.job) { rooms, sent in shell.scanClosed(rooms: rooms, sent: sent) }
            .environmentObject(shell.scans)
            .environmentObject(shell.outbox)
            .onAppear { scanning = req }
        }
        // Talk: listening.
        .sheet(item: $shell.listenRequest, onDismiss: { shell.listenDismissed() }) { _ in
          ListenSheet(listener: shell.listener)
            .presentationDetents([.fraction(0.4)])
        }
        // Add photos: camera or library.
        .confirmationDialog("Add photos to the job", isPresented: $shell.askPhotoSource, titleVisibility: .visible) {
          Button("Take a photo") { shell.photoSource = .camera }
          Button("Choose from the library") { shell.photoSource = .library }
          Button("Cancel", role: .cancel) { shell.photosPicked([]) }
        }
        .sheet(item: $shell.photoSource, onDismiss: { shell.photoSheetDismissed() }) { source in
          if source == .camera {
            CameraPicker { shell.photosPicked($0) }.ignoresSafeArea()
          } else {
            LibraryPicker { shell.libraryPicked($0) }.ignoresSafeArea()
          }
        }
    }
  }
}

import AVFoundation
import PhotosUI
import Speech
import SwiftUI
import UIKit

/// Speech to text for Talk: listens until Hunter stops talking (a short pause), or taps Done. The words go back to
/// the page as if typed. Apple's own recognizer; nothing is recorded or kept.
final class Listener: ObservableObject {
  @Published var text = ""
  @Published var problem: String?
  @Published var active = false
  /// Called once per listen with what was heard (and a problem, if it couldn't listen).
  var onFinish: ((String, String?) -> Void)?

  private let engine = AVAudioEngine()
  private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var quiet: Timer?
  private var finished = false

  func start() {
    text = ""; problem = nil; finished = false
    SFSpeechRecognizer.requestAuthorization { status in
      DispatchQueue.main.async {
        guard status == .authorized else { return self.fail("Speech isn't allowed yet. In Settings → Keystone, turn on Speech Recognition and Microphone.") }
        AVAudioApplication.requestRecordPermission { ok in
          DispatchQueue.main.async { ok ? self.begin() : self.fail("The microphone isn't allowed yet. In Settings → Keystone, turn on Microphone.") }
        }
      }
    }
  }

  private func begin() {
    guard let recognizer, recognizer.isAvailable else { return fail("Speech recognition isn't available right now. Use the keyboard's microphone instead.") }
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playAndRecord, mode: .measurement, options: [.duckOthers, .defaultToSpeaker])
      try session.setActive(true, options: .notifyOthersOnDeactivation)
      let req = SFSpeechAudioBufferRecognitionRequest()
      req.shouldReportPartialResults = true
      request = req
      let input = engine.inputNode
      input.removeTap(onBus: 0)
      input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buffer, _ in req.append(buffer) }
      engine.prepare()
      try engine.start()
      active = true
      task = recognizer.recognitionTask(with: req) { [weak self] result, error in
        DispatchQueue.main.async {
          guard let self, self.active else { return }
          if let result {
            self.text = result.bestTranscription.formattedString
            self.waitForQuiet(1.8)
            if result.isFinal { self.stop() }
          } else if error != nil {
            self.stop()
          }
        }
      }
      waitForQuiet(8) // nothing said at all: stop
    } catch {
      fail("The microphone couldn't start: \(error.localizedDescription)")
    }
  }

  private func waitForQuiet(_ seconds: TimeInterval) {
    quiet?.invalidate()
    quiet = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { [weak self] _ in self?.stop() }
  }

  /// Done listening: hands over what was heard.
  func stop() {
    quiet?.invalidate()
    if active {
      active = false
      engine.stop()
      engine.inputNode.removeTap(onBus: 0)
      request?.endAudio()
      task?.cancel()
      task = nil
      request = nil
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    finish(text, problem)
  }

  func cancel() {
    text = ""
    stop()
  }

  private func fail(_ why: String) {
    problem = why
    active = false
  }

  private func finish(_ text: String, _ problem: String?) {
    guard !finished else { return }
    finished = true
    onFinish?(text.trimmingCharacters(in: .whitespacesAndNewlines), problem)
  }
}

struct ListenSheet: View {
  @ObservedObject var listener: Listener

  var body: some View {
    VStack(spacing: 18) {
      if let problem = listener.problem {
        Text(problem).font(.title3).multilineTextAlignment(.center)
        Button("Close") { listener.stop() }.buttonStyle(.borderedProminent).controlSize(.large)
      } else {
        Image(systemName: "waveform").font(.system(size: 44)).foregroundStyle(.tint).symbolEffect(.variableColor.iterative, isActive: listener.active)
        Text(listener.text.isEmpty ? "Listening…" : listener.text).font(.title3).multilineTextAlignment(.center).frame(maxWidth: .infinity, minHeight: 60)
        HStack(spacing: 14) {
          Button("Cancel", role: .cancel) { listener.cancel() }.buttonStyle(.bordered).controlSize(.large)
          Button("Done") { listener.stop() }.buttonStyle(.borderedProminent).controlSize(.large)
        }
      }
    }
    .padding(24)
    .onAppear { listener.start() }
  }
}

/// The camera, for one photo.
struct CameraPicker: UIViewControllerRepresentable {
  var done: ([UIImage]) -> Void
  func makeCoordinator() -> Coordinator { Coordinator(done) }
  func makeUIViewController(context: Context) -> UIImagePickerController {
    let p = UIImagePickerController()
    p.sourceType = UIImagePickerController.isSourceTypeAvailable(.camera) ? .camera : .photoLibrary
    p.delegate = context.coordinator
    return p
  }
  func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

  final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    let done: ([UIImage]) -> Void
    init(_ done: @escaping ([UIImage]) -> Void) { self.done = done }
    func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
      done([info[.originalImage] as? UIImage].compactMap { $0 })
    }
    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done([]) }
  }
}

/// The photo library, for any number of photos (no permission needed: only what's picked is shared).
struct LibraryPicker: UIViewControllerRepresentable {
  var done: ([UIImage]) -> Void
  func makeCoordinator() -> Coordinator { Coordinator(done) }
  func makeUIViewController(context: Context) -> PHPickerViewController {
    var c = PHPickerConfiguration()
    c.filter = .images
    c.selectionLimit = 0
    let p = PHPickerViewController(configuration: c)
    p.delegate = context.coordinator
    return p
  }
  func updateUIViewController(_ controller: PHPickerViewController, context: Context) {}

  final class Coordinator: NSObject, PHPickerViewControllerDelegate {
    let done: ([UIImage]) -> Void
    init(_ done: @escaping ([UIImage]) -> Void) { self.done = done }
    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
      if results.isEmpty { return done([]) }
      var images = [UIImage?](repeating: nil, count: results.count)
      let lock = NSLock(), group = DispatchGroup()
      for (i, r) in results.enumerated() where r.itemProvider.canLoadObject(ofClass: UIImage.self) {
        group.enter()
        r.itemProvider.loadObject(ofClass: UIImage.self) { object, _ in
          lock.lock(); images[i] = object as? UIImage; lock.unlock()
          group.leave()
        }
      }
      group.notify(queue: .main) { self.done(images.compactMap { $0 }) }
    }
  }
}

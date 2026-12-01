import AVFoundation
import Speech

/// "Talk while you scan": turns what Hunter says during a scan into text, kept per room (the scanner takes it when a
/// room ends and it becomes that room's notes). It runs on the phone itself where it can (no one-minute limit, works
/// without signal), and quietly starts a fresh listen whenever Apple's recognizer ends one, so a long walk-through is
/// all captured. Nothing is recorded or kept but the text.
final class Narrator {
  /// The words being heard right now, for the live caption on the scan screen.
  var onCaption: ((String) -> Void)?
  private(set) var running = false

  private let engine = AVAudioEngine()
  private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var generation = 0
  private var finishedText = ""
  private var currentText = ""

  /// Everything said since the last `take()`.
  var text: String { [finishedText, currentText].filter { !$0.isEmpty }.joined(separator: " ") }

  /// Asks for the microphone and speech (once), then listens. `done` gets nil when listening, or why it can't.
  func start(_ done: @escaping (String?) -> Void) {
    SFSpeechRecognizer.requestAuthorization { status in
      guard status == .authorized else { return DispatchQueue.main.async { done("Speech isn't allowed. In Settings → Keystone, turn on Speech Recognition.") } }
      AVAudioApplication.requestRecordPermission { ok in
        DispatchQueue.main.async {
          guard ok else { return done("The microphone isn't allowed. In Settings → Keystone, turn on Microphone.") }
          do { try self.begin(); done(nil) } catch { done("The microphone couldn't start: \(error.localizedDescription)") }
        }
      }
    }
  }

  private func begin() throws {
    guard let recognizer, recognizer.isAvailable else { throw NSError(domain: "Narrator", code: 1, userInfo: [NSLocalizedDescriptionKey: "speech recognition isn't available right now"]) }
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .defaultToSpeaker])
    try session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    try session.setActive(true)
    let input = engine.inputNode
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { [weak self] buffer, _ in self?.request?.append(buffer) }
    engine.prepare()
    try engine.start()
    running = true
    listen()
  }

  /// One stretch of listening. When Apple ends it (a long pause, its time limit, an error), the words are kept and a
  /// new stretch starts.
  private func listen() {
    guard running, let recognizer else { return }
    generation += 1
    let mine = generation
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    req.addsPunctuation = true
    if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
    request = req
    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self, mine == self.generation else { return }
        if let result {
          self.currentText = result.bestTranscription.formattedString
          self.onCaption?(self.currentText)
        }
        if result?.isFinal == true || error != nil {
          self.keepCurrent()
          if self.running { DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { if mine == self.generation { self.listen() } } }
        }
      }
    }
  }

  private func keepCurrent() {
    if !currentText.isEmpty { finishedText = [finishedText, currentText].filter { !$0.isEmpty }.joined(separator: " ") }
    currentText = ""
  }

  /// What was said for the room that just ended; listening carries on for the next one.
  func take() -> String {
    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    finishedText = ""; currentText = ""
    if running {
      generation += 1 // the old stretch's last words don't come back
      request?.endAudio(); task?.cancel()
      listen()
    }
    onCaption?("")
    return t
  }

  /// Stops listening and returns whatever hasn't been taken yet.
  func stop() -> String {
    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard running else { return t }
    running = false
    generation += 1
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
    request?.endAudio(); task?.cancel()
    request = nil; task = nil
    finishedText = ""; currentText = ""
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    return t
  }
}

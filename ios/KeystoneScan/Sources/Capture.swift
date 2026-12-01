import ARKit
import RoomPlan
import SwiftUI
import UIKit

/// What a scan brought back: each room (with what was said during it, and the room type Apple guessed), and for a
/// whole-house scan the house stitched together from the rooms.
struct CapturedPiece {
  let room: CapturedRoom
  let notes: String
  let suggestedName: String?
}
struct CaptureResult {
  var pieces: [CapturedPiece]
  var house: CapturedStructure?
}

enum CaptureMode { case room, house }

/// Apple's room scanner (RoomPlan) with Keystone's live display around it: a card at the top with the time and what's
/// been found so far (walls, doors, windows, fixtures, the floor area and ceiling height as they fill in), a coaching
/// line when the scanner needs something, a mini floor plan that draws itself, a tap on the phone each time something
/// new is found, and "talk while you scan" (what Hunter says goes in that room's notes, with a live caption).
///
/// Whole-house mode keeps one AR session running from room to room ("Next room" ends a room without losing where the
/// phone is), so Apple can stitch every room into one model in the right places when he taps Finish.
final class CaptureController: UIViewController, RoomCaptureViewDelegate, RoomCaptureSessionDelegate {
  var mode: CaptureMode = .room
  var onFinish: ((CaptureResult?) -> Void)?

  private let arSession = ARSession()
  private var captureView: RoomCaptureView!
  private let config = RoomCaptureSession.Configuration()
  private enum Phase { case scanning, endingRoom, finishing, building, done }
  private var phase = Phase.scanning
  private var pieces: [CapturedPiece] = []
  private var lastRoom: CapturedPiece?

  // Talk while you scan.
  private let narrator = Narrator()
  private var talking = true
  private lazy var micButton: UIButton = {
    var c = UIButton.Configuration.filled()
    c.cornerStyle = .capsule
    c.baseBackgroundColor = UIColor(white: 1, alpha: 0.18)
    let b = UIButton(configuration: c, primaryAction: UIAction { [weak self] _ in self?.toggleTalk() })
    return b
  }()
  private let caption = UILabel()

  // The live display.
  private let card = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
  private let titleLabel = UILabel()
  private let countsLabel = UILabel()
  private let sizeLabel = UILabel()
  private let coach = PaddedLabel()
  private let toast = PaddedLabel()
  private let plan = MiniPlanView()
  private let planCard = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
  private var started = Date()
  private var clock: Timer?
  private var counts = (walls: 0, doors: 0, windows: 0, things: 0)
  private let tap = UIImpactFeedbackGenerator(style: .light)
  private let success = UINotificationFeedbackGenerator()

  private lazy var cancelButton: UIButton = button("Cancel", UIColor(white: 0.25, alpha: 0.9)) { [weak self] in self?.cancel() }
  private lazy var nextButton: UIButton = button("Next room", .systemBlue) { [weak self] in self?.nextRoom() }
  private lazy var doneButton: UIButton = button(mode == .house ? "Finish" : "Done with this room", mode == .house ? .systemGreen : .systemBlue) { [weak self] in self?.done() }

  override init(nibName: String?, bundle: Bundle?) { super.init(nibName: nibName, bundle: bundle) }
  required init?(coder: NSCoder) { super.init(coder: coder) }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    captureView = RoomCaptureView(frame: view.bounds, arSession: arSession)
    captureView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    captureView.delegate = self
    captureView.captureSession.delegate = self
    view.addSubview(captureView)
    buildDisplay()
    tap.prepare()
    narrator.onCaption = { [weak self] t in self?.showCaption(t) }
  }

  private func buildDisplay() {
    let safe = view.safeAreaLayoutGuide

    card.layer.cornerRadius = 22; card.clipsToBounds = true
    card.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.font = .systemFont(ofSize: 15, weight: .semibold); titleLabel.textColor = UIColor(white: 1, alpha: 0.75)
    countsLabel.font = .systemFont(ofSize: 19, weight: .semibold); countsLabel.textColor = .white; countsLabel.adjustsFontSizeToFitWidth = true
    countsLabel.attributedText = countsText()
    sizeLabel.font = .monospacedDigitSystemFont(ofSize: 17, weight: .regular); sizeLabel.textColor = UIColor(white: 1, alpha: 0.9); sizeLabel.numberOfLines = 2
    sizeLabel.text = mode == .house ? "Start in one room. Tap Next room as you walk into each new one." : "Walk slowly around the edge of the room"
    caption.font = .italicSystemFont(ofSize: 16); caption.textColor = UIColor(red: 1, green: 0.92, blue: 0.6, alpha: 1); caption.numberOfLines = 2
    caption.lineBreakMode = .byTruncatingHead
    caption.text = "🎙 Say what you see: damage, materials, what's being replaced"
    let top = UIStackView(arrangedSubviews: [titleLabel, micButton])
    top.axis = .horizontal; top.alignment = .center
    let stack = UIStackView(arrangedSubviews: [top, countsLabel, sizeLabel, caption])
    stack.axis = .vertical; stack.spacing = 4
    stack.translatesAutoresizingMaskIntoConstraints = false
    card.contentView.addSubview(stack)
    view.addSubview(card)
    updateMic()

    coach.font = .systemFont(ofSize: 17, weight: .bold); coach.textColor = .black; coach.backgroundColor = UIColor.systemYellow
    coach.layer.cornerRadius = 16; coach.clipsToBounds = true; coach.textAlignment = .center; coach.alpha = 0
    coach.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(coach)

    toast.font = .systemFont(ofSize: 17, weight: .semibold); toast.textColor = .white; toast.backgroundColor = UIColor.systemGreen.withAlphaComponent(0.92)
    toast.layer.cornerRadius = 16; toast.clipsToBounds = true; toast.textAlignment = .center; toast.numberOfLines = 2; toast.alpha = 0
    toast.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(toast)

    planCard.layer.cornerRadius = 18; planCard.clipsToBounds = true
    planCard.translatesAutoresizingMaskIntoConstraints = false
    plan.translatesAutoresizingMaskIntoConstraints = false
    plan.backgroundColor = .clear
    planCard.contentView.addSubview(plan)
    view.addSubview(planCard)

    let bar = UIStackView(arrangedSubviews: mode == .house ? [cancelButton, nextButton, doneButton] : [cancelButton, doneButton])
    bar.axis = .horizontal; bar.spacing = 10; bar.distribution = mode == .house ? .fillEqually : .fillProportionally
    bar.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(bar)

    NSLayoutConstraint.activate([
      card.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
      card.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -14),
      card.topAnchor.constraint(equalTo: safe.topAnchor, constant: 8),
      stack.leadingAnchor.constraint(equalTo: card.contentView.leadingAnchor, constant: 18),
      stack.trailingAnchor.constraint(equalTo: card.contentView.trailingAnchor, constant: -14),
      stack.topAnchor.constraint(equalTo: card.contentView.topAnchor, constant: 10),
      stack.bottomAnchor.constraint(equalTo: card.contentView.bottomAnchor, constant: -14),
      micButton.widthAnchor.constraint(equalToConstant: 44), micButton.heightAnchor.constraint(equalToConstant: 34),

      coach.topAnchor.constraint(equalTo: card.bottomAnchor, constant: 10),
      coach.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      coach.heightAnchor.constraint(equalToConstant: 36),

      toast.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      toast.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      toast.widthAnchor.constraint(lessThanOrEqualTo: safe.widthAnchor, constant: -40),
      toast.heightAnchor.constraint(greaterThanOrEqualToConstant: 56),

      planCard.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
      planCard.bottomAnchor.constraint(equalTo: bar.topAnchor, constant: -12),
      planCard.widthAnchor.constraint(equalToConstant: 150),
      planCard.heightAnchor.constraint(equalToConstant: 150),
      plan.leadingAnchor.constraint(equalTo: planCard.contentView.leadingAnchor, constant: 10),
      plan.trailingAnchor.constraint(equalTo: planCard.contentView.trailingAnchor, constant: -10),
      plan.topAnchor.constraint(equalTo: planCard.contentView.topAnchor, constant: 10),
      plan.bottomAnchor.constraint(equalTo: planCard.contentView.bottomAnchor, constant: -10),

      bar.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
      bar.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -14),
      bar.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -16),
      bar.heightAnchor.constraint(equalToConstant: 56),
    ])
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    startRoom()
    clock = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
    if talking { narrator.start { [weak self] problem in if let problem { self?.talking = false; self?.updateMic(); self?.showCaption(problem) } } }
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    clock?.invalidate()
    _ = narrator.stop()
    if phase == .scanning { captureView.captureSession.stop() }
  }

  private func startRoom() {
    started = Date()
    counts = (0, 0, 0, 0)
    countsLabel.attributedText = countsText()
    plan.room = nil
    phase = .scanning
    setButtons(enabled: true)
    tick()
    captureView.captureSession.run(configuration: config)
  }

  private var roomNumber: Int { pieces.count + 1 }

  private func tick() {
    let s = Int(Date().timeIntervalSince(started))
    let what: String
    switch phase {
    case .scanning: what = "SCANNING"
    case .endingRoom, .finishing: what = "WORKING OUT THE ROOM"
    case .building: what = "PUTTING THE HOUSE TOGETHER"
    case .done: what = "DONE"
    }
    let room = (phase == .building || phase == .done) ? pieces.count : roomNumber
    titleLabel.text = "\(mode == .house ? "ROOM \(room) · " : "")\(what) · \(s / 60):\(String(format: "%02d", s % 60))"
  }

  private func countsText() -> NSAttributedString {
    let out = NSMutableAttributedString()
    let parts: [(Int, String, UIColor)] = [(counts.walls, "walls", .white), (counts.doors, "doors", .systemOrange), (counts.windows, "windows", .systemCyan), (counts.things, "fixtures", .systemGreen)]
    for (i, p) in parts.enumerated() {
      if i > 0 { out.append(NSAttributedString(string: "  ·  ", attributes: [.foregroundColor: UIColor(white: 1, alpha: 0.4)])) }
      out.append(NSAttributedString(string: "\(p.0) ", attributes: [.foregroundColor: p.2, .font: UIFont.monospacedDigitSystemFont(ofSize: 20, weight: .bold)]))
      out.append(NSAttributedString(string: p.1, attributes: [.foregroundColor: UIColor(white: 1, alpha: 0.85)]))
    }
    return out
  }

  private func button(_ title: String, _ color: UIColor, _ action: @escaping () -> Void) -> UIButton {
    var c = UIButton.Configuration.filled()
    c.title = title; c.baseBackgroundColor = color; c.cornerStyle = .large
    c.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = .boldSystemFont(ofSize: 18); return a }
    c.titleLineBreakMode = .byTruncatingTail
    return UIButton(configuration: c, primaryAction: UIAction { _ in action() })
  }

  private func setButtons(enabled: Bool) {
    nextButton.isEnabled = enabled
    doneButton.isEnabled = enabled
  }

  // MARK: - Talk while you scan

  private func toggleTalk() {
    talking.toggle()
    updateMic()
    if talking {
      narrator.start { [weak self] problem in if let problem { self?.talking = false; self?.updateMic(); self?.showCaption(problem) } }
      showCaption("🎙 Listening. Say what you see.")
    } else {
      // Anything said so far stays for this room.
      pendingNotes = [pendingNotes, narrator.stop()].filter { !$0.isEmpty }.joined(separator: " ")
      showCaption("🎙 Off. Tap the microphone to talk again.")
    }
  }

  /// Words said for the current room while the microphone was turned off and on again.
  private var pendingNotes = ""

  private func takeNotes() -> String {
    let t = [pendingNotes, narrator.take()].filter { !$0.isEmpty }.joined(separator: " ")
    pendingNotes = ""
    return t
  }

  private func updateMic() {
    micButton.configuration?.image = UIImage(systemName: talking ? "mic.fill" : "mic.slash.fill")
    micButton.configuration?.baseForegroundColor = talking ? .systemRed : UIColor(white: 1, alpha: 0.7)
  }

  private func showCaption(_ text: String) {
    caption.text = text.isEmpty ? (talking ? "🎙 Listening…" : "") : (text.hasPrefix("🎙") || !talking ? text : "“\(text)”")
  }

  // MARK: - Buttons

  /// Whole house: this room is done, keep walking into the next one.
  private func nextRoom() {
    guard phase == .scanning else { return }
    phase = .endingRoom
    setButtons(enabled: false)
    hideCoach()
    tick()
    captureView.captureSession.stop(pauseARSession: false)
  }

  private func done() {
    switch phase {
    case .done:
      // Single room: its summary was showing; take it back to the app.
      if let p = lastRoom { onFinish?(CaptureResult(pieces: [p], house: nil)) }
    case .scanning:
      phase = .finishing
      setButtons(enabled: false)
      doneButton.configuration?.title = "Working out the room…"
      hideCoach()
      tick()
      captureView.captureSession.stop()
    case .endingRoom:
      phase = .finishing // the room being worked out is the last one
      setButtons(enabled: false)
    default: break
    }
  }

  private func cancel() {
    if mode == .house && !pieces.isEmpty {
      let a = UIAlertController(title: "Stop the whole-house scan?", message: "\(pieces.count) room\(pieces.count == 1 ? "" : "s") already scanned.", preferredStyle: .alert)
      a.addAction(UIAlertAction(title: "Keep the \(pieces.count) room\(pieces.count == 1 ? "" : "s")", style: .default) { _ in self.finishHouse() })
      a.addAction(UIAlertAction(title: "Throw it all away", style: .destructive) { _ in self.quit() })
      a.addAction(UIAlertAction(title: "Keep scanning", style: .cancel))
      present(a, animated: true)
      return
    }
    quit()
  }

  private func quit() {
    if phase == .scanning { captureView.captureSession.stop() }
    phase = .done
    clock?.invalidate()
    _ = narrator.stop()
    onFinish?(nil)
  }

  // MARK: - Live updates while scanning

  func captureSession(_ session: RoomCaptureSession, didUpdate room: CapturedRoom) {
    let live = Measure.room(room, name: "")
    DispatchQueue.main.async { if self.phase == .scanning { self.show(live, final: false) } }
  }

  func captureSession(_ session: RoomCaptureSession, didProvide instruction: RoomCaptureSession.Instruction) {
    let text: String?
    switch instruction {
    case .moveCloseToWall: text = "Move closer to the wall"
    case .moveAwayFromWall: text = "Step back from the wall"
    case .slowDown: text = "Slow down"
    case .turnOnLight: text = "Turn on more light"
    case .lowTexture: text = "Aim at something with more detail"
    case .normal: text = nil
    @unknown default: text = nil
    }
    DispatchQueue.main.async { if let text, self.phase == .scanning { self.showCoach(text) } else { self.hideCoach() } }
  }

  private func show(_ r: RoomScan, final: Bool) {
    let new = (r.walls.count, r.doors.count, r.windows.count + r.openings.count, r.objects.count)
    if new.0 > counts.walls || new.1 > counts.doors || new.2 > counts.windows || new.3 > counts.things { tap.impactOccurred() }
    counts = (new.0, new.1, new.2, new.3)
    countsLabel.attributedText = countsText()
    if r.floorAreaSF > 0 {
      sizeLabel.text = "\(final ? "" : "about ")\(Int(r.floorAreaSF.rounded())) SF floor · \(Int(r.perimeterLF.rounded())) LF around\(r.ceilingHeightFt > 0 ? "\nceiling \(Measure.feetInches(r.ceilingHeightFt)) · walls \(Int(r.netWallAreaSF.rounded())) SF" : "")"
    }
    plan.room = r
  }

  private func showCoach(_ text: String) {
    coach.text = text
    UIView.animate(withDuration: 0.25) { self.coach.alpha = 1 }
  }

  private func hideCoach() {
    UIView.animate(withDuration: 0.25) { self.coach.alpha = 0 }
  }

  private func flash(_ text: String) {
    toast.text = text
    UIView.animate(withDuration: 0.25) { self.toast.alpha = 1 }
    UIView.animate(withDuration: 0.4, delay: 2.6, options: []) { self.toast.alpha = 0 }
  }

  // MARK: - A room finished

  // Apple asks whether to tidy up the raw scan (yes), then hands back the finished room.
  func captureView(shouldPresent roomDataForProcessing: CapturedRoomData, error: Error?) -> Bool { true }

  func captureView(didPresent processedResult: CapturedRoom, error: Error?) {
    let piece = CapturedPiece(room: processedResult, notes: takeNotes(), suggestedName: Measure.roomType(processedResult))
    let measured = Measure.room(processedResult, name: "")
    success.notificationOccurred(.success)
    switch mode {
    case .room:
      lastRoom = piece
      phase = .done
      clock?.invalidate()
      tick()
      show(measured, final: true)
      setButtons(enabled: true)
      doneButton.configuration?.title = error == nil ? "Use this room" : "Use it anyway"
      doneButton.configuration?.baseBackgroundColor = .systemGreen
      cancelButton.configuration?.title = "Throw away"
    case .house:
      pieces.append(piece)
      if phase == .finishing { return finishHouse() }
      flash("✓ Room \(pieces.count)\(piece.suggestedName.map { ": \($0)" } ?? "") · \(Int(measured.floorAreaSF.rounded())) SF\nWalk into the next room")
      startRoom()
    }
  }

  /// Whole house: stitch the rooms into one model, then hand everything back.
  private func finishHouse() {
    guard !pieces.isEmpty else { return quit() }
    phase = .building
    clock?.invalidate()
    setButtons(enabled: false)
    cancelButton.isEnabled = false
    doneButton.configuration?.title = "Putting the house together…"
    tick()
    _ = narrator.stop()
    arSession.pause()
    let rooms = pieces.map(\.room)
    let done = pieces
    Task {
      // If the stitching fails, the rooms are still kept, just without the whole-house model.
      let house = try? await StructureBuilder(options: [.beautifyObjects]).capturedStructure(from: rooms)
      await MainActor.run {
        self.phase = .done
        self.onFinish?(CaptureResult(pieces: done, house: house))
      }
    }
  }
}

/// The room from above, drawn as it fills in: floor, walls, doors in orange, windows in blue.
final class MiniPlanView: UIView {
  var room: RoomScan? { didSet { setNeedsDisplay() } }

  override func draw(_ rect: CGRect) {
    guard let room, let g = UIGraphicsGetCurrentContext() else { return }
    let pts = room.walls.flatMap { [$0.start, $0.end] } + room.outline
    guard let minX = pts.map({ $0[0] }).min(), let maxX = pts.map({ $0[0] }).max(), let minY = pts.map({ $0[1] }).min(), let maxY = pts.map({ $0[1] }).max() else {
      let s = "Walls show here as they're found" as NSString
      s.draw(in: rect.insetBy(dx: 6, dy: 40), withAttributes: [.font: UIFont.systemFont(ofSize: 12), .foregroundColor: UIColor(white: 1, alpha: 0.6)])
      return
    }
    let k = min(rect.width / CGFloat(max(1, maxX - minX)), rect.height / CGFloat(max(1, maxY - minY)))
    let ox = rect.midX - CGFloat(minX + maxX) / 2 * k, oy = rect.midY - CGFloat(minY + maxY) / 2 * k
    func p(_ v: [Double]) -> CGPoint { CGPoint(x: ox + CGFloat(v[0]) * k, y: oy + CGFloat(v[1]) * k) }
    if room.outline.count >= 3 {
      g.beginPath(); g.move(to: p(room.outline[0])); for v in room.outline.dropFirst() { g.addLine(to: p(v)) }; g.closePath()
      UIColor(white: 1, alpha: 0.15).setFill(); g.fillPath()
    }
    g.setLineCap(.round)
    g.setStrokeColor(UIColor.white.cgColor); g.setLineWidth(3)
    for w in room.walls where w.start.count == 2 && w.end.count == 2 { g.move(to: p(w.start)); g.addLine(to: p(w.end)) }
    g.strokePath()
    for (list, color) in [(room.doors, UIColor.systemOrange), (room.windows, UIColor.systemCyan), (room.openings, UIColor.lightGray)] {
      g.setStrokeColor(color.cgColor); g.setLineWidth(5)
      for o in list where o.center.count == 2 && o.along.count == 2 {
        let h = o.widthFt / 2
        g.move(to: p([o.center[0] - o.along[0] * h, o.center[1] - o.along[1] * h])); g.addLine(to: p([o.center[0] + o.along[0] * h, o.center[1] + o.along[1] * h]))
      }
      g.strokePath()
    }
    g.setFillColor(UIColor.systemGreen.withAlphaComponent(0.7).cgColor)
    for o in room.objects { if let c = o.center, c.count == 2 { let q = p(c); g.fillEllipse(in: CGRect(x: q.x - 3, y: q.y - 3, width: 6, height: 6)) } }
  }
}

/// A label with room around its text (for the coaching pill).
final class PaddedLabel: UILabel {
  override func drawText(in rect: CGRect) { super.drawText(in: rect.insetBy(dx: 16, dy: 0)) }
  override var intrinsicContentSize: CGSize { let s = super.intrinsicContentSize; return CGSize(width: s.width + 32, height: s.height) }
}

struct CaptureScreen: UIViewControllerRepresentable {
  var mode: CaptureMode = .room
  var onFinish: (CaptureResult?) -> Void
  func makeUIViewController(context: Context) -> CaptureController {
    let c = CaptureController(nibName: nil, bundle: nil)
    c.mode = mode
    c.onFinish = onFinish
    return c
  }
  func updateUIViewController(_ c: CaptureController, context: Context) { c.onFinish = onFinish }
}

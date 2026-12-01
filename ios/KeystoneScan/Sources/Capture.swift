import RoomPlan
import SwiftUI
import UIKit

/// Apple's room scanner (RoomPlan) with Keystone's live display around it: a card at the top with the time and what's
/// been found so far (walls, doors, windows, fixtures, the floor area and ceiling height as they fill in), a coaching
/// line when the scanner needs something ("Slow down", "Move closer to the wall"), a mini floor plan that draws itself
/// as you walk, and a tap on the phone each time something new is found. Done stops it, Apple tidies the result, a
/// summary shows, and "Use this room" brings it back to the app.
final class CaptureController: UIViewController, RoomCaptureViewDelegate, RoomCaptureSessionDelegate {
  private var captureView: RoomCaptureView!
  private let config = RoomCaptureSession.Configuration()
  private var finished: CapturedRoom?
  private var stopping = false
  var onFinish: ((CapturedRoom?) -> Void)?

  // The live display.
  private let card = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
  private let titleLabel = UILabel()
  private let countsLabel = UILabel()
  private let sizeLabel = UILabel()
  private let coach = PaddedLabel()
  private let plan = MiniPlanView()
  private let planCard = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
  private var started = Date()
  private var clock: Timer?
  private var counts = (walls: 0, doors: 0, windows: 0, things: 0)
  private let tap = UIImpactFeedbackGenerator(style: .light)
  private let success = UINotificationFeedbackGenerator()

  private lazy var doneButton: UIButton = button("Done with this room", .systemBlue) { [weak self] in self?.done() }
  private lazy var cancelButton: UIButton = button("Cancel", UIColor(white: 0.25, alpha: 0.9)) { [weak self] in self?.cancel() }

  override init(nibName: String?, bundle: Bundle?) { super.init(nibName: nibName, bundle: bundle) }
  required init?(coder: NSCoder) { super.init(coder: coder) }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    captureView = RoomCaptureView(frame: view.bounds)
    captureView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    captureView.delegate = self
    captureView.captureSession.delegate = self
    view.addSubview(captureView)
    buildDisplay()
    tap.prepare()
  }

  private func buildDisplay() {
    let safe = view.safeAreaLayoutGuide

    // Top card: time and what's been found.
    card.layer.cornerRadius = 22; card.clipsToBounds = true
    card.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.font = .systemFont(ofSize: 15, weight: .semibold); titleLabel.textColor = UIColor(white: 1, alpha: 0.75)
    titleLabel.text = "SCANNING · 0:00"
    countsLabel.font = .systemFont(ofSize: 19, weight: .semibold); countsLabel.textColor = .white; countsLabel.adjustsFontSizeToFitWidth = true
    countsLabel.attributedText = countsText()
    sizeLabel.font = .monospacedDigitSystemFont(ofSize: 17, weight: .regular); sizeLabel.textColor = UIColor(white: 1, alpha: 0.9); sizeLabel.numberOfLines = 2
    sizeLabel.text = "Walk slowly around the edge of the room"
    let stack = UIStackView(arrangedSubviews: [titleLabel, countsLabel, sizeLabel])
    stack.axis = .vertical; stack.spacing = 4
    stack.translatesAutoresizingMaskIntoConstraints = false
    card.contentView.addSubview(stack)
    view.addSubview(card)

    // Coaching line, under the card, only when the scanner asks for something.
    coach.font = .systemFont(ofSize: 17, weight: .bold); coach.textColor = .black; coach.backgroundColor = UIColor.systemYellow
    coach.layer.cornerRadius = 16; coach.clipsToBounds = true; coach.textAlignment = .center; coach.alpha = 0
    coach.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(coach)

    // Mini floor plan, bottom left above the buttons.
    planCard.layer.cornerRadius = 18; planCard.clipsToBounds = true
    planCard.translatesAutoresizingMaskIntoConstraints = false
    plan.translatesAutoresizingMaskIntoConstraints = false
    plan.backgroundColor = .clear
    planCard.contentView.addSubview(plan)
    view.addSubview(planCard)

    // Buttons.
    let bar = UIStackView(arrangedSubviews: [cancelButton, doneButton])
    bar.axis = .horizontal; bar.spacing = 12; bar.distribution = .fillProportionally
    bar.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(bar)

    NSLayoutConstraint.activate([
      card.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
      card.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -14),
      card.topAnchor.constraint(equalTo: safe.topAnchor, constant: 8),
      stack.leadingAnchor.constraint(equalTo: card.contentView.leadingAnchor, constant: 18),
      stack.trailingAnchor.constraint(equalTo: card.contentView.trailingAnchor, constant: -18),
      stack.topAnchor.constraint(equalTo: card.contentView.topAnchor, constant: 12),
      stack.bottomAnchor.constraint(equalTo: card.contentView.bottomAnchor, constant: -14),

      coach.topAnchor.constraint(equalTo: card.bottomAnchor, constant: 10),
      coach.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      coach.heightAnchor.constraint(equalToConstant: 36),

      planCard.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
      planCard.bottomAnchor.constraint(equalTo: bar.topAnchor, constant: -12),
      planCard.widthAnchor.constraint(equalToConstant: 150),
      planCard.heightAnchor.constraint(equalToConstant: 150),
      plan.leadingAnchor.constraint(equalTo: planCard.contentView.leadingAnchor, constant: 10),
      plan.trailingAnchor.constraint(equalTo: planCard.contentView.trailingAnchor, constant: -10),
      plan.topAnchor.constraint(equalTo: planCard.contentView.topAnchor, constant: 10),
      plan.bottomAnchor.constraint(equalTo: planCard.contentView.bottomAnchor, constant: -10),

      bar.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 16),
      bar.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -16),
      bar.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -16),
      bar.heightAnchor.constraint(equalToConstant: 56),
    ])
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    started = Date()
    clock = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
    captureView.captureSession.run(configuration: config)
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    clock?.invalidate()
    if !stopping { captureView.captureSession.stop() }
  }

  private func tick() {
    let s = Int(Date().timeIntervalSince(started))
    titleLabel.text = "\(finished == nil ? (stopping ? "WORKING OUT THE ROOM" : "SCANNING") : "DONE") · \(s / 60):\(String(format: "%02d", s % 60))"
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
    c.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = .boldSystemFont(ofSize: 19); return a }
    return UIButton(configuration: c, primaryAction: UIAction { _ in action() })
  }

  private func done() {
    if let room = finished { onFinish?(room); return }
    stopping = true
    doneButton.isEnabled = false
    doneButton.configuration?.title = "Working out the room…"
    hideCoach()
    tick()
    captureView.captureSession.stop()
  }

  private func cancel() {
    stopping = true
    clock?.invalidate()
    captureView.captureSession.stop()
    onFinish?(nil)
  }

  // MARK: - Live updates while scanning

  func captureSession(_ session: RoomCaptureSession, didUpdate room: CapturedRoom) {
    let live = Measure.room(room, name: "")
    DispatchQueue.main.async { self.show(live, final: false) }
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
    DispatchQueue.main.async { if let text, !self.stopping { self.showCoach(text) } else { self.hideCoach() } }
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

  // MARK: - Finished

  // Apple asks whether to tidy up the raw scan (yes), then hands back the finished room.
  func captureView(shouldPresent roomDataForProcessing: CapturedRoomData, error: Error?) -> Bool { true }

  func captureView(didPresent processedResult: CapturedRoom, error: Error?) {
    finished = processedResult
    clock?.invalidate()
    tick()
    show(Measure.room(processedResult, name: ""), final: true)
    success.notificationOccurred(.success)
    doneButton.isEnabled = true
    doneButton.configuration?.title = error == nil ? "Use this room" : "Use it anyway"
    doneButton.configuration?.baseBackgroundColor = .systemGreen
    cancelButton.configuration?.title = "Throw away"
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
  var onFinish: (CapturedRoom?) -> Void
  func makeUIViewController(context: Context) -> CaptureController {
    let c = CaptureController(nibName: nil, bundle: nil)
    c.onFinish = onFinish
    return c
  }
  func updateUIViewController(_ c: CaptureController, context: Context) { c.onFinish = onFinish }
}

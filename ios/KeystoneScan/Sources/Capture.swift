import ARKit
import CoreImage
import RoomPlan
import SwiftUI
import UIKit

/// What a scan brought back: each room (with the room type Apple guessed, and notes if any), and for a
/// whole-house scan the house stitched together from the rooms.
struct CapturedPiece {
  var id = UUID()
  let room: CapturedRoom
  let notes: String
  let suggestedName: String?
  /// Photos taken while this room was scanned; their files wait in the scan's own folder until kept.
  var photos: [RoomScan.Photo] = []
  /// The scanner ended the part before itself and this one carried straight on: the same space, measured again in
  /// places (Spaces.merge puts such parts back together).
  var continues = false
  /// Keystone was left (a call, another app) while this was being scanned.
  var interrupted = false
}
struct CaptureResult {
  var pieces: [CapturedPiece]
  var house: CapturedStructure?
  /// Whole house: which visit the parts belong to (a new one, or the one carried on with), and the phone's map of the
  /// place, kept so the scan can be picked up again later in the same positions.
  var setId: String? = nil
  var worldMap: Data? = nil
  /// The folder the parts were saved in as they finished, to clear once they're on the job, and its photos.
  var keptIn: URL? = nil
  var photoFolder: URL
  var interrupted = false
  /// The level this was scanned on, and the one he tapped New level for (scanned next, on its own).
  var level: String? = nil
  var nextLevel: String? = nil
}

/// A whole-house scan to carry on with: the rooms already captured and the map the phone made of the place.
struct HouseResume {
  let setId: String
  let rooms: [CapturedRoom]
  let worldMap: ARWorldMap
}

enum CaptureMode { case room, house }

/// Apple's room scanner (RoomPlan) with Keystone's live display around it: a card at the top with the time and what's
/// been found so far (walls, doors, windows, fixtures, the floor area and ceiling height as they fill in), a coaching
/// line when the scanner needs something, a tap on the phone each time something new is found. (No floor plan while
/// scanning: it's a button on the job's screen afterwards, next to the 3D view.) (What Hunter says goes in his walk recording, not here.)
///
/// Whole-house mode keeps one AR session running from room to room ("Next room" ends a room without losing where the
/// phone is), so Apple can stitch every room into one model in the right places when he taps Finish.
final class CaptureController: UIViewController, RoomCaptureViewDelegate, RoomCaptureSessionDelegate {
  var mode: CaptureMode = .room
  var onFinish: ((CaptureResult?) -> Void)?
  /// Carry on an earlier whole-house scan: the phone first finds its place in the saved map, so the new rooms land
  /// where they belong beside the old ones.
  var resume: HouseResume?
  /// The level of the house being scanned. Every level is a scan of its own: New level finishes this one.
  var level: String?
  /// The room this is a closet of, kept with the scan in case the app closes before he's done.
  var closetOf: UUID?
  private var nextLevel: String?
  /// Where finished parts and photos are written as he goes (the job's "unfinished" folder).
  var keepIn: URL?

  // Apple's scanner stops adding to a "room" once it is too big or has run too long (about 30 ft across, a few
  // minutes). In a whole-house scan Keystone ends the piece itself before that and carries straight on in the same
  // AR session, so the scan keeps growing however big the house is and nothing has to be restarted.
  private static let pieceSeconds = 210.0, pieceFloorSF = 550.0, pieceSpanFt = 26.0
  private var liveFloorSF = 0.0, liveSpanFt = 0.0
  private var autoSplit = false
  private var lostTicks = 0, foundTicks = 0, findingSince = Date()

  private let arSession = ARSession()
  private var captureView: RoomCaptureView!
  private let config = RoomCaptureSession.Configuration()
  private enum Phase { case finding, scanning, endingRoom, finishing, building, done }
  private var phase = Phase.scanning
  private var pieces: [CapturedPiece] = []
  private var lastRoom: CapturedPiece?
  private var keeper: ScanKeeper!
  private var setId = UUID().uuidString
  private var partNumber = 0
  /// This part carries on from the last one in the same space; the app was left during it, or during the scan at all.
  private var continuing = false, interrupted = false, everInterrupted = false
  private var leftAt: Date?
  private var endedAt = Date()

  // The live display.
  private let card = UIView()
  private let titleLabel = UILabel()
  private let countsLabel = UILabel()
  private let sizeLabel = UILabel()
  private let coach = PaddedLabel()
  private let toast = PaddedLabel()
  private var started = Date()
  private var clock: Timer?
  private var counts = (walls: 0, doors: 0, windows: 0, things: 0)
  private let tap = UIImpactFeedbackGenerator(style: .light)
  private let success = UINotificationFeedbackGenerator()

  // Photos while scanning: only when he taps the shutter or taps to mark something important. (Automatic stills each
  // time the phone moved about 5 ft or turned about 40° are switched off by autoPhotos.) They're kept with the room.
  private static let autoPhotos = false
  private var photos: [RoomScan.Photo] = []
  private var lastShot: (pos: SIMD3<Float>, fwd: SIMD3<Float>, at: Date)?
  private var prevFwd: SIMD3<Float>?
  private var photoTimer: Timer?
  private let photoQueue = DispatchQueue(label: "keystone.scan-photos", qos: .utility)
  private let imaging = CIContext()
  private let shutterTap = UIImpactFeedbackGenerator(style: .medium)
  private static let maxAutoPhotos = 40
  private lazy var shutterButton: UIButton = {
    var c = UIButton.Configuration.filled()
    c.image = UIImage(systemName: "camera.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 24, weight: .semibold))
    c.baseBackgroundColor = K.ui(0xeaf3ff, 0.92); c.baseForegroundColor = K.ui(0x06203c); c.cornerStyle = .capsule
    let b = UIButton(configuration: c, primaryAction: UIAction { [weak self] _ in self?.shutter() })
    b.accessibilityLabel = "Take a photo"
    return b
  }()

  private lazy var cancelButton: UIButton = button("Cancel", K.ui(0x071428, 0.92), K.ui(0xeaf3ff), border: K.ui(0x1d3a66)) { [weak self] in self?.cancel() }
  private lazy var nextButton: UIButton = button("Next room", K.ui(0x0f2748, 0.95), K.ui(0x7fd0ff), border: K.ui(0x7fd0ff)) { [weak self] in self?.nextRoom() }
  private lazy var doneButton: UIButton = button(mode == .house ? "Finish" : "Done with this room", K.ui(0x7fd0ff), K.ui(0x06203c)) { [weak self] in self?.done() }

  private lazy var levelButton: UIButton = {
    let b = button("New level", K.ui(0x0f2748, 0.95), K.ui(0xeaf3ff), border: K.ui(0x7fd0ff)) { [weak self] in self?.newLevel() }
    b.configuration?.image = UIImage(systemName: "square.stack.3d.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .semibold))
    b.configuration?.imagePadding = 8
    return b
  }()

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
    // Tap the picture on something that matters: a photo with it ringed, and its spot kept for the sketch.
    let mark = UITapGestureRecognizer(target: self, action: #selector(markTapped(_:)))
    mark.cancelsTouchesInView = false
    captureView.addGestureRecognizer(mark)
    buildDisplay()
    tap.prepare()
    keeper = ScanKeeper(in: keepIn)
    if let resume { setId = resume.setId }
    NotificationCenter.default.addObserver(self, selector: #selector(leftApp), name: UIApplication.didEnterBackgroundNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(cameBack), name: UIApplication.willEnterForegroundNotification, object: nil)
  }

  // A call or another app: the camera is off meanwhile. The part's clock stops, and he's told where to point; the
  // rooms touched by it say so afterwards, because the phone may have moved while it couldn't see.
  @objc private func leftApp() { leftAt = Date() }
  @objc private func cameBack() {
    guard let left = leftAt else { return }
    leftAt = nil
    let away = Date().timeIntervalSince(left)
    started = started.addingTimeInterval(away)
    findingSince = findingSince.addingTimeInterval(away)
    if phase == .scanning || phase == .endingRoom { everInterrupted = true }
    guard phase == .scanning else { return }
    interrupted = true
    showCoach("You left Keystone. Point at where you just were")
  }

  private func buildDisplay() {
    let safe = view.safeAreaLayoutGuide

    card.layer.cornerRadius = 20; card.clipsToBounds = true
    card.backgroundColor = K.ui(0x0f2748, 0.92)
    card.layer.borderWidth = 1; card.layer.borderColor = K.ui(0x1d3a66).cgColor
    card.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.font = .systemFont(ofSize: 15, weight: .semibold); titleLabel.textColor = K.ui(0xa9c3e6); titleLabel.numberOfLines = 2
    countsLabel.font = .systemFont(ofSize: 19, weight: .semibold); countsLabel.textColor = K.ui(0xeaf3ff); countsLabel.adjustsFontSizeToFitWidth = true
    countsLabel.attributedText = countsText()
    sizeLabel.font = .monospacedDigitSystemFont(ofSize: 17, weight: .regular); sizeLabel.textColor = K.ui(0xeaf3ff); sizeLabel.numberOfLines = 2
    sizeLabel.text = mode == .house ? "Walk this whole level. Tap Next room at each doorway, and New level before the stairs. Tap the picture on anything important." : "Walk slowly around the edge. Tap the picture on anything important."
    let stack = UIStackView(arrangedSubviews: [titleLabel, countsLabel, sizeLabel])
    stack.axis = .vertical; stack.spacing = 4
    stack.translatesAutoresizingMaskIntoConstraints = false
    card.addSubview(stack)
    view.addSubview(card)

    coach.font = .systemFont(ofSize: 17, weight: .bold); coach.textColor = K.ui(0x06203c); coach.backgroundColor = K.ui(0xffb38a)
    coach.layer.cornerRadius = 16; coach.clipsToBounds = true; coach.textAlignment = .center; coach.alpha = 0
    coach.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(coach)

    toast.font = .systemFont(ofSize: 17, weight: .semibold); toast.textColor = K.ui(0x06203c); toast.backgroundColor = K.ui(0x9be0b4, 0.95)
    toast.layer.cornerRadius = 16; toast.clipsToBounds = true; toast.textAlignment = .center; toast.numberOfLines = 4; toast.alpha = 0
    toast.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(toast)

    shutterButton.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(shutterButton)

    let bar = UIStackView(arrangedSubviews: mode == .house ? [cancelButton, nextButton, doneButton] : [cancelButton, doneButton])
    bar.axis = .horizontal; bar.spacing = 10; bar.distribution = mode == .house ? .fillEqually : .fillProportionally
    bar.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(bar)

    if mode == .house {
      levelButton.translatesAutoresizingMaskIntoConstraints = false
      view.addSubview(levelButton)
      NSLayoutConstraint.activate([
        levelButton.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
        levelButton.bottomAnchor.constraint(equalTo: bar.topAnchor, constant: -20),
        levelButton.heightAnchor.constraint(equalToConstant: 52),
      ])
    }

    NSLayoutConstraint.activate([
      card.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
      card.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -14),
      card.topAnchor.constraint(equalTo: safe.topAnchor, constant: 8),
      stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 18),
      stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -14),
      stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
      stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -14),

      coach.topAnchor.constraint(equalTo: card.bottomAnchor, constant: 10),
      coach.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      coach.heightAnchor.constraint(equalToConstant: 36),

      toast.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      toast.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      toast.widthAnchor.constraint(lessThanOrEqualTo: safe.widthAnchor, constant: -40),
      toast.heightAnchor.constraint(greaterThanOrEqualToConstant: 56),

      bar.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
      bar.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -14),
      bar.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -16),
      bar.heightAnchor.constraint(equalToConstant: 56),

      shutterButton.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -18),
      shutterButton.bottomAnchor.constraint(equalTo: bar.topAnchor, constant: -16),
      shutterButton.widthAnchor.constraint(equalToConstant: 64),
      shutterButton.heightAnchor.constraint(equalToConstant: 64),
    ])
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    UIApplication.shared.isIdleTimerDisabled = true // the phone doesn't dim or lock while he's scanning
    if let mb = ScanKeeper.freeMB(), mb < 500 {
      let a = UIAlertController(title: "Your phone is almost full", message: "Only \(mb) MB is left. A scan may not save. Free up some space first (old videos are the quickest).", preferredStyle: .alert)
      a.addAction(UIAlertAction(title: "Stop", style: .cancel) { _ in self.throwAway() })
      a.addAction(UIAlertAction(title: "Scan anyway", style: .default) { _ in self.begin() })
      present(a, animated: true)
    } else {
      begin()
    }
  }

  private func begin() {
    if mode == .house, resume != nil { findPlace() } else { startRoom() }
    clock = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
    // Automatic photos are off (Hunter: they didn't work well; he takes photos in CompanyCam after the scan).
    // Set autoPhotos to true to bring them back.
    if Self.autoPhotos {
      photoTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in self?.photoTick() }
    }
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    UIApplication.shared.isIdleTimerDisabled = false
    clock?.invalidate()
    photoTimer?.invalidate()
    if phase == .scanning && clock != nil { captureView.captureSession.stop() }
  }

  /// Carrying on a house: run the camera against the saved map and wait until the phone knows where it is.
  private func findPlace() {
    guard let resume else { return startRoom() }
    phase = .finding
    findingSince = Date(); foundTicks = 0
    setButtons(enabled: false)
    let c = ARWorldTrackingConfiguration()
    c.initialWorldMap = resume.worldMap
    arSession.run(c, options: [.resetTracking, .removeExistingAnchors])
    sizeLabel.text = "Stand in a room you already scanned and look around slowly."
    showCoach("Finding where the last scan left off…")
    tick()
  }

  private func findingTick() {
    if let f = arSession.currentFrame, case .normal = f.camera.trackingState { foundTicks += 1 } else { foundTicks = 0 }
    if foundTicks >= 2 {
      hideCoach()
      flash("✓ Found my place. Keep scanning; new rooms line up with the earlier ones")
      return startRoom()
    }
    guard Date().timeIntervalSince(findingSince) > 45, presentedViewController == nil else { return }
    let a = UIAlertController(title: "Can't find where the last scan stopped", message: "Stand in a room you scanned before, with the lights as they were, and look around slowly. Or start this part fresh: its rooms are still measured, but they won't line up with the earlier ones, so they get a 3D model of their own. The earlier rooms and their model are kept.", preferredStyle: .alert)
    a.addAction(UIAlertAction(title: "Keep looking", style: .cancel) { _ in self.findingSince = Date() })
    a.addAction(UIAlertAction(title: "Start fresh", style: .destructive) { _ in
      self.resume = nil
      self.setId = UUID().uuidString
      self.arSession.run(ARWorldTrackingConfiguration(), options: [.resetTracking, .removeExistingAnchors])
      self.hideCoach()
      self.startRoom()
    })
    present(a, animated: true)
  }

  /// `sameSpace`: carrying straight on in the space of the last part. Photos of a part that came back empty stay, and
  /// go with this one.
  private func startRoom(sameSpace: Bool = false, keepPhotos: Bool = false) {
    liveFloorSF = 0; liveSpanFt = 0; autoSplit = false; lostTicks = 0
    continuing = sameSpace; interrupted = false
    started = Date()
    counts = (0, 0, 0, 0)
    if !keepPhotos { photos = [] }
    keepOpenPhotos()
    lastShot = nil
    countsLabel.attributedText = countsText()
    phase = .scanning
    setButtons(enabled: true)
    tick()
    captureView.captureSession.run(configuration: config)
  }

  private var roomNumber: Int { pieces.count + 1 }

  private func tick() {
    if phase == .finding { findingTick() }
    if phase == .scanning { watchScan() }
    let s = Int(Date().timeIntervalSince(phase == .finding ? findingSince : started))
    let what: String
    switch phase {
    case .finding: what = "FINDING MY PLACE"
    case .scanning: what = "SCANNING"
    case .endingRoom, .finishing: what = "WORKING OUT THE ROOM"
    case .building: what = "PUTTING THIS LEVEL TOGETHER"
    case .done: what = "DONE"
    }
    let room = (phase == .building || phase == .done) ? pieces.count : roomNumber
    titleLabel.text = "\(level.map { $0.uppercased() + " · " } ?? "")\(mode == .house ? "ROOM \(room) · " : "")\(what) · \(s / 60):\(String(format: "%02d", s % 60))\(photos.isEmpty ? "" : " · \(photos.count) photo\(photos.count == 1 ? "" : "s")")"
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

  private func button(_ title: String, _ color: UIColor, _ ink: UIColor, border: UIColor? = nil, _ action: @escaping () -> Void) -> UIButton {
    var c = UIButton.Configuration.filled()
    c.title = title; c.baseBackgroundColor = color; c.baseForegroundColor = ink; c.cornerStyle = .large
    if let border { c.background.strokeColor = border; c.background.strokeWidth = 1 }
    c.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = .boldSystemFont(ofSize: 18); return a }
    c.titleLineBreakMode = .byTruncatingTail
    return UIButton(configuration: c, primaryAction: UIAction { _ in action() })
  }

  private func setButtons(enabled: Bool) {
    nextButton.isEnabled = enabled
    doneButton.isEnabled = enabled
    shutterButton.isHidden = !(enabled && phase == .scanning)
    levelButton.isHidden = !(enabled && phase == .scanning)
  }

  // MARK: - Photos

  private static func degrees(_ a: SIMD3<Float>, _ b: SIMD3<Float>) -> Float {
    let d = simd_dot(simd_normalize(a), simd_normalize(b))
    return acos(min(1, max(-1, d))) * 180 / .pi
  }

  /// Every 0.4 s while scanning: take a photo when the phone has moved or turned enough since the last one and
  /// isn't swinging round (a blurry photo is worse than none).
  private func photoTick() {
    guard phase == .scanning, let frame = arSession.currentFrame, case .normal = frame.camera.trackingState else { return }
    let t = frame.camera.transform
    let pos = SIMD3(t.columns.3.x, t.columns.3.y, t.columns.3.z)
    let fwd = -SIMD3(t.columns.2.x, t.columns.2.y, t.columns.2.z)
    defer { prevFwd = fwd }
    if let p = prevFwd, Self.degrees(p, fwd) > 10 { return } // turning fast
    guard Date().timeIntervalSince(started) > 2.5, photos.filter({ $0.byHand != true }).count < Self.maxAutoPhotos else { return }
    if let last = lastShot {
      guard Date().timeIntervalSince(last.at) > 2.5 else { return }
      guard simd_distance(last.pos, pos) > 1.5 || Self.degrees(last.fwd, fwd) > 40 else { return }
    }
    take(frame, byHand: false)
  }

  private func shutter() {
    guard phase == .scanning, let frame = arSession.currentFrame else { return }
    shutterTap.impactOccurred()
    take(frame, byHand: true)
    let flashView = UIView(frame: view.bounds)
    flashView.backgroundColor = .white
    flashView.isUserInteractionEnabled = false
    view.addSubview(flashView)
    UIView.animate(withDuration: 0.3, animations: { flashView.alpha = 0 }) { _ in flashView.removeFromSuperview() }
  }

  /// A tap on the picture while scanning marks what he tapped as important: a photo is taken with a red ring on that
  /// spot, and where the thing is in the room is kept so the sketch can show it.
  @objc private func markTapped(_ g: UITapGestureRecognizer) {
    guard phase == .scanning, let frame = arSession.currentFrame else { return }
    let p = g.location(in: captureView), vs = captureView.bounds.size
    guard vs.width > 0, vs.height > 0 else { return }
    let raw = CGSize(width: CVPixelBufferGetWidth(frame.capturedImage), height: CVPixelBufferGetHeight(frame.capturedImage))
    let o = view.window?.windowScene?.interfaceOrientation
    let landscape = o == .landscapeLeft || o == .landscapeRight
    let img = landscape ? raw : CGSize(width: raw.height, height: raw.width)
    // The camera picture fills the screen (cropped at the sides or top); find the tap as a fraction of the photo.
    let k = max(vs.width / img.width, vs.height / img.height)
    let fx = min(1, max(0, (p.x + (img.width * k - vs.width) / 2) / (img.width * k)))
    let fy = min(1, max(0, (p.y + (img.height * k - vs.height) / 2) / (img.height * k)))
    // The same point in the sensor's own (landscape) picture, for finding the surface behind the tap.
    let sensor: CGPoint
    switch o {
    case .landscapeRight: sensor = CGPoint(x: fx, y: fy)
    case .landscapeLeft: sensor = CGPoint(x: 1 - fx, y: 1 - fy)
    case .portraitUpsideDown: sensor = CGPoint(x: 1 - fy, y: fx)
    default: sensor = CGPoint(x: fy, y: 1 - fx)
    }
    let hit = arSession.raycast(frame.raycastQuery(from: sensor, allowing: .estimatedPlane, alignment: .any)).first
    let spot = hit.map { SIMD3($0.worldTransform.columns.3.x, $0.worldTransform.columns.3.y, $0.worldTransform.columns.3.z) }
    shutterTap.impactOccurred()
    take(frame, byHand: true, mark: (CGPoint(x: fx, y: fy), spot))
    let ring = UIView(frame: CGRect(x: p.x - 34, y: p.y - 34, width: 68, height: 68))
    ring.layer.cornerRadius = 34; ring.layer.borderWidth = 5; ring.layer.borderColor = UIColor.systemRed.cgColor
    ring.isUserInteractionEnabled = false
    captureView.addSubview(ring)
    UIView.animate(withDuration: 0.5, delay: 0.9, options: [], animations: { ring.alpha = 0 }) { _ in ring.removeFromSuperview() }
    flash("★ Marked as important")
  }

  private func take(_ frame: ARFrame, byHand: Bool, mark: (tap: CGPoint, spot: SIMD3<Float>?)? = nil) {
    let t = frame.camera.transform
    let pos = SIMD3(t.columns.3.x, t.columns.3.y, t.columns.3.z)
    let fwd = -SIMD3(t.columns.2.x, t.columns.2.y, t.columns.2.z)
    let now = Date()
    lastShot = (pos, fwd, now)
    let name = "scan-\(Int(now.timeIntervalSince1970))-\(UUID().uuidString.prefix(8)).jpg"
    photos.append(RoomScan.Photo(
      file: name, takenAt: now,
      x: Double(pos.x) * Measure.ft, z: Double(pos.z) * Measure.ft,
      heading: (Double(atan2(fwd.x, -fwd.z)) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360),
      byHand: byHand ? true : nil,
      important: mark == nil ? nil : true,
      tapX: mark.map { Double($0.tap.x) }, tapY: mark.map { Double($0.tap.y) },
      markX: mark?.spot.map { Double($0.x) * Measure.ft }, markZ: mark?.spot.map { Double($0.z) * Measure.ft }))
    tick()
    // The camera's picture comes sideways (the sensor is landscape); turn it the way the phone is held.
    let orientation: CGImagePropertyOrientation
    switch view.window?.windowScene?.interfaceOrientation {
    case .landscapeRight: orientation = .up
    case .landscapeLeft: orientation = .down
    case .portraitUpsideDown: orientation = .left
    default: orientation = .right
    }
    let image = CIImage(cvPixelBuffer: frame.capturedImage).oriented(orientation)
    let url = keeper.photoFolder.appendingPathComponent(name)
    let ctx = imaging
    keepOpenPhotos()
    photoQueue.async { [weak self] in
      func write(_ d: Data) {
        do { try d.write(to: url, options: .atomic) } catch { DispatchQueue.main.async { [weak self] in self?.flash("That photo didn't save. Your phone may be full") } }
      }
      guard let space = CGColorSpace(name: CGColorSpace.sRGB),
            let data = ctx.jpegRepresentation(of: image, colorSpace: space, options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.85])
      else { return }
      // A marked photo gets a red ring where he tapped.
      if let tap = mark?.tap, let base = UIImage(data: data) {
        let format = UIGraphicsImageRendererFormat(); format.scale = 1
        let ringed = UIGraphicsImageRenderer(size: base.size, format: format).image { c in
          base.draw(at: .zero)
          let r = max(base.size.width, base.size.height) * 0.06
          let box = CGRect(x: tap.x * base.size.width - r, y: tap.y * base.size.height - r, width: r * 2, height: r * 2)
          c.cgContext.setStrokeColor(UIColor.white.cgColor); c.cgContext.setLineWidth(r * 0.22); c.cgContext.strokeEllipse(in: box)
          c.cgContext.setStrokeColor(UIColor.systemRed.cgColor); c.cgContext.setLineWidth(r * 0.14); c.cgContext.strokeEllipse(in: box)
        }
        if let d = ringed.jpegData(compressionQuality: 0.85) { return write(d) }
      }
      write(data)
    }
  }

  /// The list of this part's photos, on the phone too, so they aren't loose files if the app closes now.
  private func keepOpenPhotos() {
    guard let k = keeper else { return }
    let list = photos
    photoQueue.async { k.saveOpenPhotos(list) }
  }

  /// Once a second while scanning: say so when the phone has lost its place (nothing is added until it finds it
  /// again), and in a whole-house scan bank the piece before Apple's scanner fills up.
  private func watchScan() {
    if let f = arSession.currentFrame {
      if case .normal = f.camera.trackingState { if lostTicks >= 3 { hideCoach() }; lostTicks = 0 } else { lostTicks += 1 }
      if lostTicks == 3 { showCoach("Lost my place. Point back at where you just were and hold still") }
    }
    guard mode == .house, !autoSplit, lostTicks == 0 else { return }
    let secs = Date().timeIntervalSince(started)
    if secs > Self.pieceSeconds || (secs > 20 && (liveFloorSF > Self.pieceFloorSF || liveSpanFt > Self.pieceSpanFt)) {
      autoSplit = true
      nextRoom()
    }
  }

  // MARK: - Buttons

  /// Whole house: this room is done, keep walking into the next one.
  private func nextRoom() {
    guard phase == .scanning else { return }
    phase = .endingRoom
    endedAt = Date()
    setButtons(enabled: false)
    hideCoach()
    tick()
    captureView.captureSession.stop(pauseARSession: false)
  }

  /// This level is done: finish it as Finish does, then the job's screen starts the next one fresh. (Following the
  /// phone up a staircase is where a scan loses its place, so nothing is scanned on the stairs.)
  private func newLevel() {
    guard phase == .scanning else { return }
    let a = UIAlertController(title: "Which level is next?", message: "This level is finished and saved first. Then go there and start: each level is a fresh scan.", preferredStyle: .alert)
    for name in Levels.usual where name != level {
      a.addAction(UIAlertAction(title: name, style: .default) { _ in self.finish(then: name) })
    }
    a.addAction(UIAlertAction(title: "Other…", style: .default) { _ in
      let other = UIAlertController(title: "What is it called?", message: nil, preferredStyle: .alert)
      other.addTextField { $0.placeholder = "Third floor, garage…"; $0.autocapitalizationType = .sentences }
      other.addAction(UIAlertAction(title: "Cancel", style: .cancel))
      other.addAction(UIAlertAction(title: "Next", style: .default) { [weak other] _ in
        let name = LevelPicker.tidy(other?.textFields?.first?.text ?? "", self.level.map { [$0] } ?? [])
        if !name.isEmpty { self.finish(then: name) }
      })
      self.present(other, animated: true)
    })
    a.addAction(UIAlertAction(title: "Keep scanning here", style: .cancel))
    present(a, animated: true)
  }

  private func finish(then next: String) {
    nextLevel = next
    // The scanner may have closed a part by itself while he was choosing: done() finishes from there too.
    done()
  }

  private func done() {
    switch phase {
    case .done:
      // Single room: its summary was showing; take it back to the app.
      if let p = lastRoom { onFinish?(CaptureResult(pieces: [p], house: nil, keptIn: keeper.folder, photoFolder: keeper.photoFolder, interrupted: everInterrupted, level: level)) }
    case .scanning:
      phase = .finishing
      endedAt = Date()
      setButtons(enabled: false)
      doneButton.configuration?.title = "Working out the room…"
      hideCoach()
      tick()
      // A house keeps the camera session until its map of the place has been saved (finishHouse pauses it).
      if mode == .house { captureView.captureSession.stop(pauseARSession: false) } else { captureView.captureSession.stop() }
    case .endingRoom:
      phase = .finishing // the room being worked out is the last one
      setButtons(enabled: false)
    default: break
    }
  }

  private func cancel() {
    if mode == .house && !pieces.isEmpty {
      let n = pieces.count
      let a = UIAlertController(title: "Stop the whole-house scan?", message: "\(n) room\(n == 1 ? "" : "s") or part\(n == 1 ? "" : "s") already scanned\(phase == .scanning ? ", plus the one you're in now" : "").", preferredStyle: .alert)
      a.addAction(UIAlertAction(title: "Keep everything and finish", style: .default) { _ in self.keepRooms() })
      a.addAction(UIAlertAction(title: "Throw it all away", style: .destructive) { _ in self.throwAway() })
      a.addAction(UIAlertAction(title: phase == .scanning ? "Keep scanning" : "Go back", style: .cancel))
      present(a, animated: true)
      return
    }
    // Barely started: nothing to lose. Otherwise a slip of the thumb next to Done shouldn't cost him the room.
    if phase == .finding || (phase == .scanning && photos.isEmpty && Date().timeIntervalSince(started) < 10) { return throwAway() }
    let a = UIAlertController(title: "Throw this scan away?", message: "This room\(photos.isEmpty ? "" : " and its \(photos.count) photo\(photos.count == 1 ? "" : "s")") won't be kept.", preferredStyle: .alert)
    a.addAction(UIAlertAction(title: "Throw it away", style: .destructive) { _ in self.throwAway() })
    a.addAction(UIAlertAction(title: phase == .scanning ? "Keep scanning" : "Go back", style: .cancel))
    present(a, animated: true)
  }

  /// "Keep everything": the room he's in is finished too, then the house. If that room has been working itself out
  /// for a while and isn't coming, finish with the rest.
  private func keepRooms() {
    switch phase {
    case .scanning, .endingRoom, .finishing:
      if phase != .scanning && Date().timeIntervalSince(endedAt) > 20 { finishHouse() } else { done() }
    default: break
    }
  }

  private func throwAway() {
    let k: ScanKeeper? = keeper
    quit()
    photoQueue.async { k?.clear() } // after any photo still being written
  }

  private func quit() {
    if phase == .scanning && clock != nil { captureView.captureSession.stop() }
    phase = .done
    arSession.pause()
    clock?.invalidate()
    photoTimer?.invalidate()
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
    if !final {
      liveFloorSF = r.floorAreaSF
      let pts = r.walls.flatMap { [$0.start, $0.end] }.filter { $0.count == 2 }
      if let x0 = pts.map({ $0[0] }).min(), let x1 = pts.map({ $0[0] }).max(), let y0 = pts.map({ $0[1] }).min(), let y1 = pts.map({ $0[1] }).max() {
        liveSpanFt = max(x1 - x0, y1 - y0)
      }
    }
    countsLabel.attributedText = countsText()
    if r.floorAreaSF > 0 {
      sizeLabel.text = "\(final ? "" : "about ")\(Int(r.floorAreaSF.rounded())) SF floor · \(Int(r.perimeterLF.rounded())) LF around\(r.ceilingHeightFt > 0 ? "\nceiling \(Measure.feetInches(r.ceilingHeightFt)) · walls \(Int(r.netWallAreaSF.rounded())) SF" : "")"
    }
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
    // A result that arrives after he finished or threw the scan away changes nothing.
    guard phase == .scanning || phase == .endingRoom || phase == .finishing else { return }
    let stoppedItself = phase == .scanning // Apple's scanner gave up; he hadn't tapped anything
    photoQueue.sync {} // the room's last photos are written before the room is handed over
    let piece = CapturedPiece(room: processedResult, notes: "", suggestedName: Measure.roomType(processedResult), photos: photos, continues: continuing, interrupted: interrupted)
    let measured = Measure.room(processedResult, name: "")
    let empty = processedResult.walls.isEmpty && processedResult.floors.isEmpty
    let reason = error.map { "\(String(describing: $0)) \($0.localizedDescription)".lowercased() } ?? ""
    let tooHot = error != nil && (reason.contains("toohot") || reason.contains("too hot") || ProcessInfo.processInfo.thermalState == .critical)
    // On the phone at once, before anything else can go wrong.
    var kept = true
    if !empty { partNumber += 1; kept = keep(piece, partNumber) }
    success.notificationOccurred(empty || error != nil || !kept ? .warning : .success)
    switch mode {
    case .room:
      lastRoom = piece
      phase = .done
      clock?.invalidate()
      tick()
      show(measured, final: true)
      setButtons(enabled: true)
      doneButton.configuration?.title = error == nil ? "Use this room" : "Use it anyway"
      doneButton.configuration?.baseBackgroundColor = K.ui(0x9be0b4)
      cancelButton.configuration?.title = "Throw away"
      if !kept { flash("Your phone is full, so this room may not save. Free up some space before you go on") }
      if let error, stoppedItself { showCoach(tooHot ? "The phone got too hot and stopped" : "The scanner stopped: \(error.localizedDescription)") }
    case .house:
      if !empty { pieces.append(piece) }
      if phase == .finishing { return finishHouse() }
      let why = error.map { " (\($0.localizedDescription))" } ?? ""
      if tooHot {
        phase = .endingRoom
        setButtons(enabled: false)
        return askTooHot(sameSpace: empty ? continuing : true, keepPhotos: empty)
      }
      // A part that came back empty (the scanner lost its place, or stopped itself) isn't kept; the scan goes on, and
      // the photos taken in it go with the next part.
      if empty {
        flash("That last part didn't come out\(why). Scan it again; everything before it is kept\(photos.isEmpty ? "" : ", and so are its photos")")
        return startRoom(sameSpace: continuing, keepPhotos: true)
      }
      if !kept {
        flash("Your phone is full: that part isn't saved yet. Tap Finish now, then free up some space")
      } else if stoppedItself {
        flash("The scanner stopped itself\(why). That part is saved. Keep scanning where you are")
      } else if autoSplit {
        flash("✓ Saved that part (\(Int(measured.floorAreaSF.rounded())) SF). Keep walking, still scanning")
      } else {
        flash("✓ Room \(pieces.count)\(piece.suggestedName.map { ": \($0)" } ?? "") · \(Int(measured.floorAreaSF.rounded())) SF\nWalk into the next room")
      }
      startRoom(sameSpace: autoSplit || stoppedItself)
    }
  }

  /// Writes a finished part to the phone. False when it couldn't (a full phone).
  private func keep(_ p: CapturedPiece, _ number: Int) -> Bool {
    let part = SavedPart(id: p.id, room: p.room, suggestedName: p.suggestedName, photos: p.photos, continues: p.continues, interrupted: p.interrupted, setId: mode == .house ? setId : nil, startedAt: started, level: level, partOf: closetOf)
    do { try keeper.save(part, number: number); return true } catch { return false }
  }

  private func askTooHot(sameSpace: Bool, keepPhotos: Bool) {
    let a = UIAlertController(title: "The phone is too hot to scan", message: "Everything scanned so far is saved. Let it cool for a few minutes, or finish with what you have.", preferredStyle: .alert)
    a.addAction(UIAlertAction(title: "It has cooled, keep scanning", style: .default) { _ in self.startRoom(sameSpace: sameSpace, keepPhotos: keepPhotos) })
    a.addAction(UIAlertAction(title: "Finish", style: .default) { _ in self.finishHouse() })
    ask(a)
  }

  /// Shows a question even when another one is already up.
  private func ask(_ a: UIAlertController) {
    if let up = presentedViewController { up.dismiss(animated: false) { self.present(a, animated: true) } } else { present(a, animated: true) }
  }

  /// Whole house: stitch the rooms into one model, then hand everything back.
  private func finishHouse() {
    guard phase != .building && phase != .done else { return }
    guard !pieces.isEmpty else {
      if photos.isEmpty {
        guard let nextLevel else { return throwAway() }
        // Nothing here, but he said which level is next: on to that one.
        phase = .done
        arSession.pause()
        clock?.invalidate()
        let k: ScanKeeper? = keeper
        photoQueue.async { k?.clear() }
        onFinish?(CaptureResult(pieces: [], house: nil, photoFolder: keeper.photoFolder, nextLevel: nextLevel))
        return
      }
      // Nothing was measured, but there are photos he took: his choice.
      phase = .endingRoom
      let a = UIAlertController(title: "Nothing was measured", message: "You took \(photos.count) photo\(photos.count == 1 ? "" : "s"). Scan the room again to keep \(photos.count == 1 ? "it" : "them").", preferredStyle: .alert)
      a.addAction(UIAlertAction(title: "Scan it again", style: .default) { _ in
        self.nextLevel = nil
        self.doneButton.configuration?.title = "Finish"
        self.startRoom(keepPhotos: true)
      })
      a.addAction(UIAlertAction(title: "Throw away the photos", style: .destructive) { _ in self.throwAway() })
      return ask(a)
    }
    // The last part came back empty: its photos go with the part before it.
    if let last = pieces.last, !photos.isEmpty, !last.photos.contains(where: { $0.file == photos[0].file }) {
      pieces[pieces.count - 1].photos += photos
      _ = keep(pieces[pieces.count - 1], partNumber)
    }
    phase = .building
    hideCoach()
    clock?.invalidate()
    setButtons(enabled: false)
    cancelButton.isEnabled = false
    doneButton.configuration?.title = "Putting it together…"
    tick()
    // Every room of the house, earlier visits first, so the model is the whole house and not just today's part.
    let rooms = (resume?.rooms ?? []) + pieces.map(\.room)
    let base = CaptureResult(pieces: pieces, house: nil, setId: setId, keptIn: keeper.folder, photoFolder: keeper.photoFolder, interrupted: everInterrupted, level: level, nextLevel: nextLevel)
    // The phone's map of the place is kept, so the scan can be carried on later in the same positions.
    arSession.getCurrentWorldMap { map, _ in
      let saved = map.flatMap { try? NSKeyedArchiver.archivedData(withRootObject: $0, requiringSecureCoding: true) }
      DispatchQueue.main.async {
        self.arSession.pause()
        Task {
          // If the stitching fails, the rooms are still kept, just without the whole-house model.
          let house = try? await StructureBuilder(options: [.beautifyObjects]).capturedStructure(from: rooms)
          await MainActor.run {
            guard self.phase == .building else { return }
            self.phase = .done
            var all = base
            all.worldMap = saved
            all.house = house
            self.onFinish?(all)
          }
        }
      }
    }
  }
}

/// A label with room around its text (for the coaching pill).
final class PaddedLabel: UILabel {
  override func drawText(in rect: CGRect) { super.drawText(in: rect.insetBy(dx: 16, dy: 0)) }
  override var intrinsicContentSize: CGSize { let s = super.intrinsicContentSize; return CGSize(width: s.width + 32, height: s.height) }
}

struct CaptureScreen: UIViewControllerRepresentable {
  var mode: CaptureMode = .room
  var resume: HouseResume? = nil
  var keepIn: URL? = nil
  var level: String? = nil
  var closetOf: UUID? = nil
  var onFinish: (CaptureResult?) -> Void
  func makeUIViewController(context: Context) -> CaptureController {
    let c = CaptureController(nibName: nil, bundle: nil)
    c.mode = mode
    c.resume = resume
    c.keepIn = keepIn
    c.level = level
    c.closetOf = closetOf
    c.onFinish = onFinish
    return c
  }
  func updateUIViewController(_ c: CaptureController, context: Context) { c.onFinish = onFinish }
}

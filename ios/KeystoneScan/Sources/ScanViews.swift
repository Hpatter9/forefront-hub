import ARKit
import RoomPlan
import SwiftUI
import UIKit

/// Each job's scanned rooms, kept on the phone (Documents/scans/<job>.json, 3D models in Documents/scans/<job>/)
/// until they're sent, so a lost signal or a closed app doesn't lose a scan. A scan made before there's a job in
/// Homebase gets a negative number (minus the time it was started) until it's put on a job.
final class ScanStore: ObservableObject {
  @Published var scans: [Int: JobScan] = [:]

  private var folder: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("scans", isDirectory: true) }
  private func file(_ n: Int) -> URL { folder.appendingPathComponent("\(n).json") }
  func modelFolder(_ n: Int) -> URL { folder.appendingPathComponent("\(n)", isDirectory: true) }
  func modelURL(_ n: Int, _ room: RoomScan) -> URL? {
    guard let m = room.model else { return nil }
    let u = modelFolder(n).appendingPathComponent(m)
    return FileManager.default.fileExists(atPath: u.path) ? u : nil
  }
  func photoFolder(_ n: Int) -> URL { modelFolder(n).appendingPathComponent("photos", isDirectory: true) }
  func photoURL(_ n: Int, _ p: RoomScan.Photo) -> URL? {
    let u = photoFolder(n).appendingPathComponent(p.file)
    return FileManager.default.fileExists(atPath: u.path) ? u : nil
  }
  // A whole-house scan to carry on with later: Apple's rooms as captured, and the phone's map of the place.
  private func houseRoomsFile(_ n: Int) -> URL { modelFolder(n).appendingPathComponent("house-rooms.json") }
  private func houseMapFile(_ n: Int) -> URL { modelFolder(n).appendingPathComponent("house.worldmap") }
  func saveHouse(_ n: Int, rooms: [CapturedRoom], worldMap: Data?) {
    guard let worldMap, !rooms.isEmpty, let d = try? JSONEncoder().encode(rooms) else { return }
    try? FileManager.default.createDirectory(at: modelFolder(n), withIntermediateDirectories: true)
    try? d.write(to: houseRoomsFile(n), options: .atomic)
    try? worldMap.write(to: houseMapFile(n), options: .atomic)
  }
  func canResumeHouse(_ n: Int) -> Bool {
    FileManager.default.fileExists(atPath: houseRoomsFile(n).path) && FileManager.default.fileExists(atPath: houseMapFile(n).path)
  }
  func houseResume(_ n: Int) -> HouseResume? {
    guard let d = try? Data(contentsOf: houseRoomsFile(n)), let rooms = try? JSONDecoder().decode([CapturedRoom].self, from: d),
          let m = try? Data(contentsOf: houseMapFile(n)), let map = try? NSKeyedUnarchiver.unarchivedObject(ofClass: ARWorldMap.self, from: m) else { return nil }
    return HouseResume(rooms: rooms, worldMap: map)
  }
  func forgetHouse(_ n: Int) {
    try? FileManager.default.removeItem(at: houseRoomsFile(n))
    try? FileManager.default.removeItem(at: houseMapFile(n))
  }

  func houseURL(_ s: JobScan) -> URL? {
    guard let m = s.houseModel else { return nil }
    let u = modelFolder(s.jobNumber).appendingPathComponent(m)
    return FileManager.default.fileExists(atPath: u.path) ? u : nil
  }

  private func load(_ n: Int) -> JobScan? {
    guard let d = try? Data(contentsOf: file(n)) else { return nil }
    let dec = JSONDecoder(); dec.dateDecodingStrategy = .iso8601
    return try? dec.decode(JobScan.self, from: d)
  }

  func scan(for job: Job) -> JobScan {
    if let s = scans[job.jobNumber] { return s }
    if let s = load(job.jobNumber) { scans[job.jobNumber] = s; return s }
    return JobScan(jobNumber: job.jobNumber, jobName: job.name, address: job.address, rooms: [])
  }

  func save(_ s: JobScan) {
    scans[s.jobNumber] = s
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let e = JSONEncoder(); e.outputFormatting = [.prettyPrinted, .sortedKeys]; e.dateEncodingStrategy = .iso8601
    try? e.encode(s).write(to: file(s.jobNumber), options: .atomic)
  }

  /// Scans not on a job yet, newest first.
  func drafts() -> [JobScan] {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
    return names.compactMap { n -> JobScan? in
      guard n.hasSuffix(".json"), let num = Int(n.dropLast(5)), num < 0 else { return nil }
      return scans[num] ?? load(num)
    }
    .filter { !$0.rooms.isEmpty }
    .sorted { $0.jobNumber < $1.jobNumber }
  }

  func newDraftNumber() -> Int { -Int(Date().timeIntervalSince1970) }

  func remove(_ n: Int) {
    scans[n] = nil
    try? FileManager.default.removeItem(at: file(n))
    try? FileManager.default.removeItem(at: modelFolder(n))
  }

  /// Puts a scan made without a job onto a job: its rooms (renamed "Bedroom 2" if the job has a Bedroom already) and
  /// 3D models join whatever the job already has, and the no-job scan is gone.
  func move(_ draft: JobScan, to job: Job) -> JobScan {
    var target = scan(for: job)
    let to = modelFolder(job.jobNumber)
    try? FileManager.default.createDirectory(at: to, withIntermediateDirectories: true)
    let from = modelFolder(draft.jobNumber)
    // The photos folder's files join the job's photos folder (moving the folder itself fails when the job has one).
    let photosFrom = photoFolder(draft.jobNumber), photosTo = photoFolder(job.jobNumber)
    try? FileManager.default.createDirectory(at: photosTo, withIntermediateDirectories: true)
    for name in (try? FileManager.default.contentsOfDirectory(atPath: photosFrom.path)) ?? [] {
      try? FileManager.default.moveItem(at: photosFrom.appendingPathComponent(name), to: photosTo.appendingPathComponent(name))
    }
    for name in (try? FileManager.default.contentsOfDirectory(atPath: from.path)) ?? [] where name != "photos" {
      try? FileManager.default.moveItem(at: from.appendingPathComponent(name), to: to.appendingPathComponent(name))
    }
    for var r in draft.rooms {
      let taken = Set(target.rooms.map(\.name))
      if taken.contains(r.name) { var i = 2; while taken.contains("\(r.name) \(i)") { i += 1 }; r.name = "\(r.name) \(i)" }
      target.rooms.append(r)
    }
    if draft.houseModel != nil { target.houseModel = draft.houseModel }
    if target.address.isEmpty { target.address = job.address }
    target.jobName = job.name
    save(target)
    remove(draft.jobNumber)
    return target
  }
}

/// Everything about measuring, as one screen stack that slides up over Keystone: one job's rooms, or (opened from
/// the Jobs screen) the scans that aren't on a job yet.
struct ScanFlow: View {
  let job: Job?
  let close: (_ rooms: Int, _ sent: Bool) -> Void
  var body: some View {
    NavigationStack {
      if let job { JobScanView(job: job, close: close) } else { DraftsView(close: close) }
    }
    .preferredColorScheme(.dark)
  }
}

/// Scans made before the job was in Homebase: start a new one, or open one to keep scanning or put it on a job.
struct DraftsView: View {
  @EnvironmentObject var store: ScanStore
  let close: (_ rooms: Int, _ sent: Bool) -> Void
  @State private var list: [JobScan] = []
  @State private var open: Int?

  var body: some View {
    KScreen(title: "Scan without a job", leadingIcon: "xmark", leading: { close(0, false) }) {
      Text("Scan now and put it on the job later, when it's in Homebase. The scans stay on this phone until then.")
        .font(.system(size: 17)).foregroundStyle(K.muted)
      KButton(title: "Start a new scan", icon: "plus", kind: .primary) { open = store.newDraftNumber() }
        .disabled(!RoomCaptureSession.isSupported)
      if !RoomCaptureSession.isSupported { Text("This iPhone has no LiDAR scanner, so it can't measure rooms.").foregroundStyle(K.warn) }
      if !list.isEmpty {
        KCap("Waiting for a job")
        ForEach(list, id: \.jobNumber) { s in
          Button { open = s.jobNumber } label: {
            KRow(title: s.jobName.isEmpty ? "Scan from \(started(s))" : s.jobName, sub: "\(s.rooms.count) room\(s.rooms.count == 1 ? "" : "s") · \(Fmt.sf(s.floorSF)) floor · \(started(s))", badge: s.houseModel != nil ? "house" : nil)
          }
          .buttonStyle(.plain)
        }
      }
    }
    .navigationDestination(item: $open) { n in
      JobScanView(job: Job(id: "", jobNumber: n, name: store.drafts().first { $0.jobNumber == n }?.jobName ?? "", address: "", stage: ""), close: close)
    }
    .onAppear { list = store.drafts() }
    .onChange(of: open) { if open == nil { list = store.drafts() } }
  }

  private func started(_ s: JobScan) -> String {
    let d = Date(timeIntervalSince1970: TimeInterval(-s.jobNumber))
    return d.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day().hour().minute())
  }
}

private let roomNames = ["Kitchen", "Living Room", "Dining Room", "Family Room", "Bedroom", "Primary Bedroom", "Bathroom", "Primary Bathroom", "Half Bath", "Hallway", "Laundry", "Closet", "Basement", "Office", "Entry", "Mudroom", "Garage", "Stairs"]

struct JobScanView: View {
  @EnvironmentObject var store: ScanStore
  @Environment(\.dismiss) private var dismiss
  @AppStorage("units") private var units = "ftin"
  @State private var job: Job
  let close: (_ rooms: Int, _ sent: Bool) -> Void

  init(job: Job, close: @escaping (_ rooms: Int, _ sent: Bool) -> Void) {
    _job = State(initialValue: job)
    self.close = close
  }

  @State private var scan: JobScan?
  @State private var capturing = false
  @State private var captureMode = CaptureMode.room
  @State private var captureResume: HouseResume?
  @State private var pending: CapturedPiece?
  @State private var model: ShownModel?
  @State private var plan: ShownPlan?
  @State private var pickModel = false
  @State private var naming = false
  @State private var roomName = ""
  @State private var sending = false
  @State private var sent = false
  @State private var status: String?
  @State private var confirmClear = false
  @State private var picking = false
  @State private var picked: Job?
  @State private var openRoom: UUID?
  @State private var walk: ShownWalk?

  private var isDraft: Bool { job.jobNumber < 0 }

  var body: some View {
    KScreen(title: title, subtitle: subtitle, leadingIcon: isDraft ? "chevron.left" : "xmark", leading: leave, trailing: { menu }) {
      if isDraft {
        KField(label: "What is it? (so you can find it later)", placeholder: "Address or the owner's name", text: Binding(
          get: { scan?.jobName ?? "" },
          set: { v in var s = scan ?? store.scan(for: job); s.jobName = v; scan = s; if !s.rooms.isEmpty { store.save(s) } }
        ))
      }

      if RoomCaptureSession.isSupported {
        if !(scan?.rooms.isEmpty ?? true), store.canResumeHouse(job.jobNumber) {
          KButton(title: "Keep scanning this house", icon: "house.fill", kind: .primary) {
            captureResume = store.houseResume(job.jobNumber); captureMode = .house; capturing = true
          }
          KButton(title: "Start a new whole-house scan", icon: "house", kind: .line) { captureResume = nil; captureMode = .house; capturing = true }
        } else {
          KButton(title: "Scan the whole house", icon: "house.fill", kind: .primary) { captureResume = nil; captureMode = .house; capturing = true }
        }
        KButton(title: "Scan one room", icon: "viewfinder", kind: .line) { captureMode = .room; capturing = true }
        if scan?.rooms.isEmpty ?? true {
          Text("Whole house: walk it all in one go. Tap Next room at each doorway; a big area saves itself in parts as you go, so the scan never fills up. Finish puts the house together, and you can come back later with Keep scanning this house.")
            .font(.system(size: 16)).foregroundStyle(K.muted)
        }
      } else {
        Text("This iPhone has no LiDAR scanner, so it can't measure rooms.").foregroundStyle(K.warn)
      }

      if let scan, !scan.rooms.isEmpty {
        HStack(spacing: 10) {
          KButton(title: "3D view", icon: "cube", kind: .line) { show3D() }
          KButton(title: "Floor plan", icon: "square.grid.3x3", kind: .line) { plan = ShownPlan(image: FloorPlan.image(scan), title: "Floor plan") }
        }
        KButton(title: "Scope walk document", icon: "doc.richtext", kind: .line) {
          walk = ShownWalk(data: Walkthrough.pdf(scan) { store.photoURL(job.jobNumber, $0) }, title: "Scope walk \(title)")
        }

        KCap("Rooms (\(scan.rooms.count))")
        ForEach(scan.rooms) { r in
          Button { openRoom = r.id } label: {
            KRow(title: r.name, sub: "\(Fmt.sf(r.floorAreaSF)) floor · ceiling \(Fmt.len(r.ceilingHeightFt, units)) · \(r.doors.count) door\(r.doors.count == 1 ? "" : "s") · \(r.windows.count) window\(r.windows.count == 1 ? "" : "s")", badge: (r.notes ?? "").isEmpty ? nil : "note.text")
          }
          .buttonStyle(.plain)
        }

        KCap(isDraft ? "Whole scan" : "Whole job")
        KCard {
          KStat("Floor", Fmt.sf(scan.floorSF))
          KStat("Walls (openings out)", Fmt.sf(scan.wallsNetSF))
          KStat("Ceilings", Fmt.sf(scan.ceilingSF))
          KStat("Drywall (walls + ceilings)", Fmt.sf(scan.drywallSF))
          KStat("Baseboard", Fmt.lf(scan.baseboardLF))
          KStat("Doors · windows", "\(scan.rooms.reduce(0) { $0 + $1.doors.count }) · \(scan.rooms.reduce(0) { $0 + $1.windows.count })")
        }

        if isDraft {
          KButton(title: "Put it on a job", icon: "folder.badge.plus", kind: .primary) { picking = true }
          Text("Pick the job once it's in Homebase. Then you can send the measurements and the 3D model to it.")
            .font(.system(size: 15)).foregroundStyle(K.muted)
        } else {
          KButton(title: sending ? "Sending…" : "Send to Homebase", icon: "paperplane.fill", kind: .primary, busy: sending) { Task { await send() } }
            .disabled(sending)
          Text("Sends the measurements, the floor plan, the 3D models, the photos and the photo walkthrough to this job's Documents in Homebase. Keystone on the laptop puts them in the job and the photos in CompanyCam.")
            .font(.system(size: 15)).foregroundStyle(K.muted)
        }
      }

      if let status {
        KCard { Text(status).font(.system(size: 17)).foregroundStyle(status.hasPrefix("✓") ? K.ok : K.ink) }
      }
    }
    .navigationDestination(item: $openRoom) { id in
      if let b = roomBinding(id) {
        RoomDetailView(room: b, model: store.modelURL(job.jobNumber, b.wrappedValue), photoURL: { store.photoURL(job.jobNumber, $0) }) {
          guard var s = scan else { return }
          s.rooms.removeAll { $0.id == id }
          store.save(s); scan = s
        }
      } else {
        KScreen(title: "Room removed", leading: { openRoom = nil }) { Text("This room was removed.").foregroundStyle(K.muted) }
      }
    }
    .confirmationDialog("Remove every room on this \(isDraft ? "scan" : "job")?", isPresented: $confirmClear, titleVisibility: .visible) {
      Button("Remove all", role: .destructive) { guard var s = scan else { return }; s.rooms = []; s.houseModel = nil; store.save(s); store.forgetHouse(job.jobNumber); scan = s }
    }
    .confirmationDialog("Which room in 3D?", isPresented: $pickModel, titleVisibility: .visible) {
      ForEach(scan?.rooms ?? []) { r in
        if let u = store.modelURL(job.jobNumber, r) { Button(r.name) { model = ShownModel(url: u, title: r.name) } }
      }
    }
    .confirmationDialog(picked.map { "Put this scan on \($0.name.isEmpty ? "#\($0.jobNumber)" : $0.name)?" } ?? "", isPresented: Binding(get: { picked != nil }, set: { if !$0 { picked = nil } }), titleVisibility: .visible) {
      Button("Put it on the job and send it") { attach(send: true) }
      Button("Just put it on the job") { attach(send: false) }
      Button("Cancel", role: .cancel) { picked = nil }
    }
    .onAppear { if scan == nil { scan = store.scan(for: job) } }
    .fullScreenCover(item: $model) { m in ModelViewer(url: m.url, title: m.title) }
    .fullScreenCover(item: $plan) { p in FloorPlanViewer(image: p.image, title: p.title) }
    .fullScreenCover(item: $walk) { w in WalkthroughViewer(data: w.data, title: w.title) }
    .sheet(isPresented: $picking) {
      JobPicker { j in picking = false; DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { picked = j } }
    }
    .fullScreenCover(isPresented: $capturing) {
      CaptureScreen(mode: captureMode, resume: captureMode == .house ? captureResume : nil) { result in
        capturing = false
        guard let result, !result.pieces.isEmpty else { return }
        if captureMode == .room, let piece = result.pieces.first {
          pending = piece; roomName = piece.suggestedName.map(numbered) ?? ""; naming = true
        } else {
          keepHouse(result)
        }
      }
      .ignoresSafeArea()
    }
    .sheet(isPresented: $naming) { nameSheet }
  }

  private var title: String {
    if isDraft { return (scan?.jobName ?? "").isEmpty ? "New scan" : scan!.jobName }
    return job.name.isEmpty ? "Job #\(job.jobNumber)" : job.name
  }
  private var subtitle: String {
    if isDraft { return "Not on a job yet" }
    return [job.address, job.stage].filter { !$0.isEmpty }.joined(separator: " · ")
  }

  private func leave() {
    if isDraft { dismiss() } else { close(scan?.rooms.count ?? 0, sent) }
  }

  private var menu: some View {
    Menu {
      if let scan, !scan.rooms.isEmpty {
        Button { UIPasteboard.general.string = scan.summary(units); status = "Copied. Paste it in a note, a text or an email." } label: { Label("Copy measurements", systemImage: "doc.on.doc") }
        ShareLink(item: scan.summary(units)) { Label("Share measurements…", systemImage: "square.and.arrow.up") }
      }
      Picker("Show lengths as", selection: $units) {
        Text("Feet and inches (12' 6\")").tag("ftin")
        Text("Decimal feet (12.5 ft)").tag("decimal")
      }
      if !(scan?.rooms.isEmpty ?? true) {
        Divider()
        Button(role: .destructive) { confirmClear = true } label: { Label("Remove every room", systemImage: "trash") }
      }
    } label: { KRoundLabel(icon: "ellipsis") }
  }

  private func show3D() {
    guard let scan else { return }
    if let house = store.houseURL(scan) { model = ShownModel(url: house, title: "Whole house"); return }
    let rooms = scan.rooms.filter { store.modelURL(job.jobNumber, $0) != nil }
    if rooms.count == 1, let r = rooms.first, let u = store.modelURL(job.jobNumber, r) { model = ShownModel(url: u, title: r.name) }
    else if rooms.isEmpty { status = "There's no 3D model for these rooms." }
    else { pickModel = true }
  }

  private func roomBinding(_ id: UUID) -> Binding<RoomScan>? {
    guard let room = scan?.rooms.first(where: { $0.id == id }) else { return nil }
    return Binding(
      get: { scan?.rooms.first(where: { $0.id == id }) ?? room },
      set: { new in
        guard var s = scan, let i = s.rooms.firstIndex(where: { $0.id == id }) else { return }
        s.rooms[i] = new; store.save(s); scan = s
      }
    )
  }

  private var nameSheet: some View {
    NavigationStack {
      KScreen(title: "Which room was that?", leadingIcon: "trash", leading: { pending = nil; naming = false }) {
        KField(label: "Room name", placeholder: "Kitchen", text: $roomName)
        KButton(title: "Save this room", icon: "checkmark", kind: .primary) { keep() }
          .disabled(roomName.trimmingCharacters(in: .whitespaces).isEmpty)
        KCap("Pick one")
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 10)], spacing: 10) {
          ForEach(roomNames, id: \.self) { s in
            Button { roomName = numbered(s) } label: {
              Text(s).font(.system(size: 17)).frame(maxWidth: .infinity, minHeight: 50)
                .foregroundStyle(K.ink)
                .background(K.panel, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(K.line, lineWidth: 1))
            }
            .buttonStyle(.plain)
          }
        }
        Text("The trash button at the top throws this room away.").font(.system(size: 15)).foregroundStyle(K.muted)
      }
    }
    .interactiveDismissDisabled()
  }

  /// "Bedroom" again becomes "Bedroom 2".
  private func numbered(_ s: String) -> String {
    let taken = Set(scan?.rooms.map(\.name) ?? [])
    if !taken.contains(s) { return s }
    var i = 2
    while taken.contains("\(s) \(i)") { i += 1 }
    return "\(s) \(i)"
  }

  /// A measured room with its notes and its 3D model (as Apple builds it: walls, doors, windows and fixtures).
  private func measured(_ piece: CapturedPiece, name: String) -> RoomScan {
    var room = Measure.room(piece.room, name: name)
    if !piece.notes.isEmpty { room.notes = piece.notes }
    let dir = store.modelFolder(job.jobNumber)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let file = "\(room.id.uuidString).usdz"
    if (try? piece.room.export(to: dir.appendingPathComponent(file))) != nil { room.model = file }
    // The photos taken during the scan move from the scanner's waiting folder to the job's photos folder.
    let photos = store.photoFolder(job.jobNumber)
    try? FileManager.default.createDirectory(at: photos, withIntermediateDirectories: true)
    let kept = piece.photos.filter { p in
      (try? FileManager.default.moveItem(at: CaptureController.photoFolder.appendingPathComponent(p.file), to: photos.appendingPathComponent(p.file))) != nil
    }
    if !kept.isEmpty { room.photos = kept }
    return room
  }

  private func keep() {
    guard let piece = pending else { return }
    var s = scan ?? store.scan(for: job)
    s.rooms.append(measured(piece, name: roomName.trimmingCharacters(in: .whitespaces)))
    store.save(s); scan = s
    pending = nil; naming = false; status = nil
  }

  /// A whole-house scan: every room named from what Apple thought it was (rename any of them), and the house model.
  private func keepHouse(_ result: CaptureResult) {
    var s = scan ?? store.scan(for: job)
    for (i, piece) in result.pieces.enumerated() {
      let taken = Set(s.rooms.map(\.name))
      var name = piece.suggestedName ?? "Room \(i + 1)"
      if taken.contains(name) { var n = 2; while taken.contains("\(name) \(n)") { n += 1 }; name = "\(name) \(n)" }
      s.rooms.append(measured(piece, name: name))
    }
    store.saveHouse(job.jobNumber, rooms: result.houseRooms, worldMap: result.worldMap)
    if let house = result.house {
      let dir = store.modelFolder(job.jobNumber)
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      let file = "house-\(Int(Date().timeIntervalSince1970)).usdz"
      if (try? house.export(to: dir.appendingPathComponent(file))) != nil { s.houseModel = file }
    }
    store.save(s); scan = s
    status = "✓ \(result.pieces.count) room\(result.pieces.count == 1 ? "" : "s") added\(result.house != nil ? ". Tap 3D view to check the house" : ""). Tap a room to rename it or add notes."
  }

  /// A no-job scan goes onto the job picked (and is sent, if asked).
  private func attach(send andSend: Bool) {
    guard let j = picked, let s = scan else { return }
    picked = nil
    scan = store.move(s, to: j)
    job = j
    status = "✓ Put on \(j.name.isEmpty ? "#\(j.jobNumber)" : j.name)."
    if andSend { Task { await send() } }
  }

  private func send() async {
    guard let scan, let setup = SetupStore.load() else { status = "This iPhone isn't connected to Keystone. Connect it from Settings in Keystone."; return }
    let hb = HomebaseClient(setup: setup)
    sending = true; status = nil
    defer { sending = false }
    let stamp = { let f = DateFormatter(); f.dateFormat = "yyyyMMdd-HHmm"; return f.string(from: Date()) }()
    let base = "room-scan-\(job.jobNumber)-\(stamp)"
    // The same files also go straight into the job's Google Drive folder (sketch, photos/field), so they're there
    // for an estimate at once, without Keystone on the PC.
    var forDrive: [(folder: String, name: String, mime: String, data: Data)] = []
    do {
      let target = try await hb.resolve(job)
      let e = JSONEncoder(); e.outputFormatting = [.prettyPrinted, .sortedKeys]; e.dateEncodingStrategy = .iso8601
      let json = try e.encode(scan)
      try await hb.upload(job: target, fileName: "\(base).json", mime: "application/json", data: json, title: "Room measurements (Keystone)")
      forDrive.append(("sketch", "\(base).json", "application/json", json))
      guard let png = FloorPlan.image(scan).pngData() else { throw NSError(domain: "Scan", code: 1, userInfo: [NSLocalizedDescriptionKey: "Couldn't draw the floor plan."]) }
      try await hb.upload(job: target, fileName: "\(base).png", mime: "image/png", data: png, title: "Floor plan (Keystone)")
      forDrive.append(("sketch", "\(base).png", "image/png", png))
      // The 3D models are extra: one that Homebase won't take doesn't stop the rest.
      var models = 0
      for r in scan.rooms {
        guard let u = store.modelURL(job.jobNumber, r), let d = try? Data(contentsOf: u) else { continue }
        let safe = r.name.replacingOccurrences(of: "[^A-Za-z0-9]+", with: "-", options: .regularExpression)
        forDrive.append(("sketch", "\(base)-\(safe).usdz", "model/vnd.usdz+zip", d))
        if (try? await hb.upload(job: target, fileName: "\(base)-\(safe).usdz", mime: "model/vnd.usdz+zip", data: d, title: "\(r.name) in 3D (Keystone)")) != nil { models += 1 }
      }
      if let house = store.houseURL(scan), let d = try? Data(contentsOf: house) {
        forDrive.append(("sketch", "\(base)-whole-house.usdz", "model/vnd.usdz+zip", d))
        if (try? await hb.upload(job: target, fileName: "\(base)-whole-house.usdz", mime: "model/vnd.usdz+zip", data: d, title: "Whole house in 3D (Keystone)")) != nil { models += 1 }
      }
      // Photos from the scan, each once: Homebase Documents as field photos, which Keystone on the PC files with the
      // job's photos and sends on to CompanyCam. The name carries when it was taken and the room.
      var photos = 0, photoFails = 0
      var marked = scan
      for (ri, r) in scan.rooms.enumerated() {
        let safe = r.name.replacingOccurrences(of: "[^A-Za-z0-9]+", with: "-", options: .regularExpression)
        for (pi, p) in (r.photos ?? []).enumerated() {
          guard let u = store.photoURL(job.jobNumber, p), let d = try? Data(contentsOf: u) else { continue }
          let name = "field-photo-scan-\(job.jobNumber)-\(Int(p.takenAt.timeIntervalSince1970))-\(safe)\(p.important == true ? "-IMPORTANT" : "")-\(pi + 1).jpg"
          forDrive.append(("photos/field", name, "image/jpeg", d))
          if p.sent == true { continue }
          if (try? await hb.upload(job: target, fileName: name, mime: "image/jpeg", data: d, title: "\(r.name) photo (Keystone scan)", kind: "photo")) != nil {
            photos += 1
            marked.rooms[ri].photos?[pi].sent = true
          } else { photoFails += 1 }
        }
      }
      if photos > 0 { store.save(marked); self.scan = marked }
      // The photo walkthrough (every room's sketch with its photos pinned where they were taken), for the office.
      // The scope walk document: every room's sketch and measurements, with its photos pinned where they were
      // taken. It sits in Homebase Documents for the office and mitigation.
      let pdf = Walkthrough.pdf(scan) { store.photoURL(job.jobNumber, $0) }
      let walkName = "scope-walk-\(job.jobNumber)-\(stamp).pdf"
      let walked = (try? await hb.upload(job: target, fileName: walkName, mime: "application/pdf", data: pdf, title: "Scope walk: sketch, measurements and photos (Keystone)")) != nil
      forDrive.append(("sketch", walkName, "application/pdf", pdf))
      let drive = await toDrive(forDrive)
      sent = true
      status = "✓ Sent \(scan.rooms.count) room\(scan.rooms.count == 1 ? "" : "s")\(models > 0 ? ", \(models) 3D model\(models == 1 ? "" : "s")" : "")\(photos > 0 ? " and \(photos) photo\(photos == 1 ? "" : "s") (they go on to CompanyCam from Keystone)" : "")\(walked ? ", with the scope walk document," : "") to \(job.name) in Homebase. \(drive)\(photoFails > 0 ? " \(photoFails) photo\(photoFails == 1 ? "" : "s") didn't go; Send again to retry them." : "")"
    } catch {
      status = "Not sent: \(error.localizedDescription) The scans are kept on the phone; try again when you have signal."
    }
  }
}

extension JobScanView {
  /// Adds the files to the job's Google Drive folder, skipping any already there. Says how it went in a few words.
  func toDrive(_ files: [(folder: String, name: String, mime: String, data: Data)]) async -> String {
    guard let drive = DriveClient() else { return "Not put in Google Drive: this phone has no Google sign-in (connect it again from the laptop)." }
    do {
      let jobFolder = try await drive.jobFolder(number: job.jobNumber, name: job.name)
      var added = 0, failed = 0
      for path in Set(files.map(\.folder)) {
        let place = try await drive.place(path, in: jobFolder)
        for f in files where f.folder == path && !place.names.contains(f.name) {
          if (try? await drive.upload(name: f.name, mime: f.mime, data: f.data, to: place.id)) != nil { added += 1 } else { failed += 1 }
        }
      }
      return failed > 0 ? "Google Drive took \(added) file\(added == 1 ? "" : "s"); \(failed) didn't go (Send again to retry)." : "Also in the job's Google Drive folder."
    } catch {
      return "Not put in Google Drive: \(error.localizedDescription)"
    }
  }
}

struct ShownModel: Identifiable { let id = UUID(); let url: URL; let title: String }
struct ShownPlan: Identifiable { let id = UUID(); let image: UIImage; let title: String }
struct ShownWalk: Identifiable { let id = UUID(); let data: Data; let title: String }

/// Choose the job a no-job scan belongs to: open jobs from Homebase, or search all of them.
struct JobPicker: View {
  let pick: (Job) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""
  @State private var jobs: [Job] = []
  @State private var busy = false
  @State private var problem: String?

  var body: some View {
    NavigationStack {
      KScreen(title: "Which job?", leadingIcon: "xmark", leading: { dismiss() }) {
        KField(label: "Find a job", placeholder: "Name, street or number", text: $query)
        if busy { HStack(spacing: 10) { ProgressView().tint(K.accent); Text("Reading Homebase…").foregroundStyle(K.muted) } }
        if let problem { Text(problem).foregroundStyle(K.warn) }
        ForEach(jobs) { j in
          Button { pick(j) } label: { KRow(title: j.name.isEmpty ? "#\(j.jobNumber)" : j.name, sub: ["#\(j.jobNumber)", j.address, j.stage].filter { !$0.isEmpty }.joined(separator: " · ")) }
            .buttonStyle(.plain)
        }
        if !busy && jobs.isEmpty && problem == nil { Text("No jobs match.").foregroundStyle(K.muted) }
      }
    }
    .task(id: query) {
      if !query.isEmpty { try? await Task.sleep(nanoseconds: 450_000_000) }
      if Task.isCancelled { return }
      await load()
    }
  }

  private func load() async {
    guard let setup = SetupStore.load() else { problem = "This iPhone isn't connected to Keystone. Connect it from Settings in Keystone."; return }
    busy = true; problem = nil
    defer { busy = false }
    do { jobs = try await HomebaseClient(setup: setup).jobs(search: query) } catch { if !Task.isCancelled { problem = error.localizedDescription } }
  }
}

/// One room in full: its sizes, every wall, the doors, windows and openings with which wall they're in, the fixtures
/// the scanner recognised, notes, and its 3D model and floor plan.
struct RoomDetailView: View {
  @AppStorage("units") private var units = "ftin"
  @Environment(\.dismiss) private var dismiss
  @Binding var room: RoomScan
  let model: URL?
  var photoURL: (RoomScan.Photo) -> URL? = { _ in nil }
  let delete: () -> Void

  @State private var shown: ShownModel?
  @State private var plan: ShownPlan?
  @State private var editingHeight = false
  @State private var heightText = ""
  @State private var confirmDelete = false
  @State private var adding: RoomScan.Extra?
  @State private var viewing: RoomScan.Photo?

  var body: some View {
    KScreen(title: room.name, subtitle: "\(Fmt.sf(room.floorAreaSF)) floor", leading: { dismiss() }) {
      KField(label: "Room name", placeholder: "Room name", text: $room.name)
      HStack(spacing: 10) {
        if let model { KButton(title: "3D view", icon: "cube", kind: .line) { shown = ShownModel(url: model, title: room.name) } }
        KButton(title: "Floor plan", icon: "square.grid.3x3", kind: .line) {
          plan = ShownPlan(image: (room.photos ?? []).isEmpty ? FloorPlan.image(JobScan(jobNumber: 0, jobName: room.name, address: "", rooms: [room])) : Walkthrough.plan(room).image, title: room.name)
        }
      }

      KCap("Size")
      KCard {
        KStat("Floor", Fmt.sf(room.floorAreaSF))
        KStat("Ceiling", Fmt.sf(room.ceilingAreaSF))
        Button { heightText = String(format: "%.1f", room.ceilingHeightFt); editingHeight = true } label: {
          HStack(alignment: .firstTextBaseline) {
            Text("Ceiling height").font(.system(size: 17)).foregroundStyle(K.muted)
            Spacer()
            Text(Fmt.len(room.ceilingHeightFt, units)).font(.system(size: 17, weight: .medium)).monospacedDigit().foregroundStyle(K.ink)
            Image(systemName: "pencil").font(.system(size: 15)).foregroundStyle(K.accent)
          }
        }
        .buttonStyle(.plain)
        if let m = room.measuredCeilingFt { KStat("Scanner measured", Fmt.len(m, units)) }
        KStat("Perimeter", Fmt.lf(room.perimeterLF))
        KStat("Baseboard (doorways out)", Fmt.lf(room.baseboardLF))
        KStat("Walls, gross", Fmt.sf(room.wallAreaSF))
        KStat("Doors, windows, openings", Fmt.sf(room.openingsSF))
        KStat("Walls, net", Fmt.sf(room.netWallAreaSF))
        KStat("Drywall / paint (walls + ceiling)", Fmt.sf(room.drywallSF))
        KStat("Volume", "\(Int(room.volumeCF).formatted()) CF")
      }

      KCap("Walls (\(room.walls.count))")
      KCard {
        ForEach(Array(room.walls.enumerated()), id: \.offset) { i, w in
          KStat("Wall \(i + 1)\(w.curved == true ? " · curved" : "")\(w.areaSF != nil ? " · shaped top" : "")", "\(Fmt.len(w.lengthFt, units)) × \(Fmt.len(w.heightFt, units)) · \(Fmt.sf(w.areaSF ?? w.lengthFt * w.heightFt))")
        }
      }

      let ow = room.doors + room.windows + room.openings
      if !ow.isEmpty {
        KCap("Doors, windows and openings (\(ow.count))")
        KCard {
          ForEach(Array(ow.enumerated()), id: \.offset) { _, o in
            KStat(o.kind.capitalized + (room.wallNumber(of: o).map { " · wall \($0)" } ?? ""), "\(Fmt.len(o.widthFt, units)) × \(Fmt.len(o.heightFt, units))")
          }
        }
      }

      if !room.objects.isEmpty {
        KCap("Fixtures the scanner saw (\(room.objects.count))")
        KCard {
          ForEach(Array(room.objects.enumerated()), id: \.offset) { _, o in
            KStat(o.kind.capitalized + (o.steps.map { " · about \($0) steps" } ?? ""), "\(Fmt.len(o.widthFt, units)) × \(Fmt.len(o.depthFt, units)) · \(Fmt.len(o.heightFt, units)) tall")
          }
        }
      }

      KCap("Stairs, railings and other (the scanner can't see these)")
      if let extras = room.extras, !extras.isEmpty {
        KCard {
          ForEach(extras) { x in
            Button { adding = x } label: {
              HStack { Text(x.line(units)).font(.system(size: 16)).foregroundStyle(K.ink).multilineTextAlignment(.leading); Spacer(); Image(systemName: "pencil").foregroundStyle(K.accent) }
            }.buttonStyle(.plain)
          }
        }
      }
      HStack(spacing: 10) {
        KButton(title: "Add stairs", icon: "stairs", kind: .line) { adding = RoomScan.Extra(kind: "stairs") }
        KButton(title: "Add railing", icon: "align.vertical.bottom", kind: .line) { adding = RoomScan.Extra(kind: "railing") }
      }
      KButton(title: "Add something else", icon: "plus", kind: .line) { adding = RoomScan.Extra(kind: "other") }

      if let photos = room.photos, !photos.isEmpty {
        KCap("Photos from the scan (\(photos.count))")
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: 8)], spacing: 8) {
          ForEach(photos) { p in
            Button { viewing = p } label: {
              ZStack(alignment: .topTrailing) {
                if let u = photoURL(p), let img = UIImage(contentsOfFile: u.path) {
                  Image(uiImage: img).resizable().scaledToFill().frame(minWidth: 0, maxWidth: .infinity).frame(height: 130).clipped()
                } else {
                  Rectangle().fill(K.panel).frame(height: 130).overlay(Image(systemName: "photo").foregroundStyle(K.muted))
                }
                HStack(spacing: 4) {
                  if p.important == true { Image(systemName: "star.fill").foregroundStyle(.red) }
                  if p.sent == true { Image(systemName: "checkmark.circle.fill").foregroundStyle(K.ok) }
                }
                .padding(6)
              }
              .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)
          }
        }
        Text("A check means it's in Homebase (Keystone sends it on to CompanyCam). Tap a photo to see it or remove it.").font(.system(size: 15)).foregroundStyle(K.muted)
      }

      KField(label: "Notes", placeholder: "Damage, materials, what to replace…", text: Binding(get: { room.notes ?? "" }, set: { room.notes = $0.isEmpty ? nil : $0 }), multiline: true)

      KButton(title: "Remove this room", icon: "trash", kind: .danger) { confirmDelete = true }
    }
    .fullScreenCover(item: $shown) { m in ModelViewer(url: m.url, title: m.title) }
    .fullScreenCover(item: $plan) { p in FloorPlanViewer(image: p.image, title: p.title) }
    .fullScreenCover(item: $viewing) { p in
      PhotoViewer(url: photoURL(p), title: room.name) {
        if let u = photoURL(p) { try? FileManager.default.removeItem(at: u) }
        room.photos?.removeAll { $0.id == p.id }
        if room.photos?.isEmpty == true { room.photos = nil }
      }
    }
    .sheet(item: $adding) { x in
      ExtraForm(extra: x, isNew: !(room.extras ?? []).contains { $0.id == x.id }) { saved in
        var list = room.extras ?? []
        if let saved { if let i = list.firstIndex(where: { $0.id == saved.id }) { list[i] = saved } else { list.append(saved) } }
        else { list.removeAll { $0.id == x.id } }
        room.extras = list.isEmpty ? nil : list
      }
    }
    .alert("Ceiling height (feet)", isPresented: $editingHeight) {
      TextField("8.0", text: $heightText).keyboardType(.decimalPad)
      Button("Save") { if let v = Double(heightText.replacingOccurrences(of: ",", with: ".")), v > 3, v < 40 { room.setCeiling(v) } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Every wall gets this height and the wall areas are worked out again. Use decimal feet: 8' 6\" is 8.5.")
    }
    .confirmationDialog("Remove \(room.name)?", isPresented: $confirmDelete, titleVisibility: .visible) {
      Button("Remove", role: .destructive) { dismiss(); DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { delete() } }
    }
  }
}

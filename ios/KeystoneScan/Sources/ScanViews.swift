import ARKit
import RoomPlan
import SwiftUI
import UIKit

/// Each job's scanned rooms, kept on the phone (Documents/scans/<job>.json, 3D models in Documents/scans/<job>/)
/// until they're sent, so a lost signal or a closed app doesn't lose a scan. A scan made before there's a job in
/// Homebase gets a negative number (minus the time it was started) until it's put on a job.
final class ScanStore: ObservableObject {
  @Published var scans: [Int: JobScan] = [:]
  @Published var problem: String?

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

  private func load(_ n: Int) -> JobScan? {
    guard let d = try? Data(contentsOf: file(n)) else { return nil }
    let dec = JSONDecoder(); dec.dateDecodingStrategy = .iso8601
    return try? dec.decode(JobScan.self, from: d)
  }

  func scan(for job: Job) -> JobScan {
    if let s = scans[job.jobNumber] { return s }
    if var s = load(job.jobNumber) { s.refreshChecks(); scans[job.jobNumber] = s; return s }
    return JobScan(jobNumber: job.jobNumber, jobName: job.name, address: job.address, rooms: [])
  }

  /// False when the phone wouldn't take it (it's full): the scan is then only in memory, and `problem` says so.
  @discardableResult
  func save(_ scan: JobScan) -> Bool {
    var s = scan
    s.refreshChecks()
    scans[s.jobNumber] = s
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let e = JSONEncoder(); e.outputFormatting = [.prettyPrinted, .sortedKeys]; e.dateEncodingStrategy = .iso8601
    let ok = (try? e.encode(s).write(to: file(s.jobNumber), options: .atomic)) != nil
    let said = ok ? nil : "Your phone is full, so your last change isn't saved. Free up some space, then change anything here to save it again."
    if problem != said { problem = said }
    return ok
  }

  /// One photo reached Homebase. Only its own mark is changed, on the scan as it is now.
  func markSent(_ n: Int, photo id: String) {
    guard var s = scans[n] ?? load(n) else { return }
    for i in s.rooms.indices {
      guard let k = s.rooms[i].photos?.firstIndex(where: { $0.id.uuidString == id }) else { continue }
      s.rooms[i].photos?[k].sent = true
      save(s)
      return
    }
  }

  /// Every scan on the phone, on a job or not.
  func everything() -> [JobScan] {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
    // A first scan that never got to Finish has only its folder.
    let numbers = Set(names.compactMap { Int($0.hasSuffix(".json") ? String($0.dropLast(5)) : $0) })
    return numbers.compactMap { num -> JobScan? in
      if let s = scans[num] ?? load(num) { return s }
      return leftovers(num).isEmpty ? nil : JobScan(jobNumber: num, jobName: "", address: "", rooms: [])
    }
    .sorted { $0.jobNumber < $1.jobNumber }
  }

  /// Scans not on a job yet, newest first.
  func drafts() -> [JobScan] {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
    // A first scan that never got to Finish has only its folder.
    let numbers = Set(names.compactMap { Int($0.hasSuffix(".json") ? String($0.dropLast(5)) : $0) }.filter { $0 < 0 })
    return numbers.compactMap { num -> JobScan? in
      let s = scans[num] ?? load(num) ?? JobScan(jobNumber: num, jobName: "", address: "", rooms: [])
      return s.rooms.isEmpty && leftovers(num).isEmpty ? nil : s
    }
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
    var draft = draft
    migrateHouse(&draft)
    migrateHouse(&target)
    mergeFolder(from, into: to)
    for var r in draft.rooms {
      let taken = Set(target.rooms.map(\.name))
      if taken.contains(r.name) { var i = 2; while taken.contains("\(r.name) \(i)") { i += 1 }; r.name = "\(r.name) \(i)" }
      target.rooms.append(r)
    }
    if let houses = draft.houses { target.houses = (target.houses ?? []) + houses }
    if draft.houseModel != nil { target.houseModel = draft.houseModel }
    if target.address.isEmpty { target.address = job.address }
    target.jobName = job.name
    target.refreshChecks()
    // On a full phone the scan without a job stays too, rather than being lost.
    if save(target) { remove(draft.jobNumber) }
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
            KRow(title: s.jobName.isEmpty ? "Scan from \(started(s))" : s.jobName, sub: "\(s.rooms.count) room\(s.rooms.count == 1 ? "" : "s") · \(Fmt.sf(s.floorSF)) floor · \(started(s))\(store.leftovers(s.jobNumber).isEmpty ? "" : " · not finished")", badge: s.houseModel != nil ? "house" : nil)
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
  @EnvironmentObject var outbox: Outbox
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
  /// The level being scanned, the room a closet is being scanned for, and the questions around them.
  @State private var captureLevel: String?
  @State private var closetOf: UUID?
  @State private var pickLevel = false
  @State private var typeLevel = false
  @State private var levelText = ""
  @State private var again: String?
  @State private var upNext: String?
  @State private var pickHouse = false
  @State private var pending: CaptureResult?
  @State private var leftovers: [Leftover] = []
  @State private var confirmTrash = false
  @State private var model: ShownModel?
  @State private var plan: ShownPlan?
  @State private var pickModel = false
  @State private var naming = false
  @State private var roomName = ""
  @State private var preparing = false
  @State private var confirmStop = false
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

      if let problem = store.problem { KCard { Text(problem).font(.system(size: 17)).foregroundStyle(K.warn) } }
      ForEach(leftovers) { l in
        LeftoverCard(leftover: l) {
          let r = store.recover(l, into: scan ?? store.scan(for: job))
          scan = r.scan; status = r.note
          leftovers = store.leftovers(job.jobNumber)
          rebuildHouse()
        } throwAway: {
          store.throwAway(l)
          leftovers = store.leftovers(job.jobNumber)
        }
      }

      if RoomCaptureSession.isSupported {
        ForEach(resumable, id: \.self) { level in
          KButton(title: level.isEmpty ? "Keep scanning this house" : "Keep scanning: \(level)", icon: "house.fill", kind: .line) { carryOn(level.isEmpty ? nil : level) }
        }
        KButton(title: (scan?.rooms.isEmpty ?? true) ? "Scan the whole house" : "Scan a level", icon: "square.stack.3d.up.fill", kind: .primary) { pickLevel = true }
        KButton(title: "Scan one room", icon: "viewfinder", kind: .line) { closetOf = nil; captureLevel = nil; captureMode = .room; capturing = true }
        if scan?.rooms.isEmpty ?? true {
          Text("Whole house: walk one level at a time. Tap Next room at each doorway; a big area saves itself in parts as you go, so the scan never fills up. Before the stairs, tap New level: that level is finished, and the next one starts fresh when you get there.")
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

        ForEach(scan.levels, id: \.self) { level in
          let on = scan.on(level)
          KCap(scan.hasLevels ? "\(JobScan.levelTitle(level)) (\(on.rooms.count))" : "Rooms (\(on.rooms.count))")
          ForEach(on.listed) { r in
            Button { openRoom = r.id } label: {
              KRow(title: r.name, sub: rowText(r, in: scan), badge: (r.notes ?? "").isEmpty ? nil : "note.text")
            }
            .buttonStyle(.plain)
            .padding(.leading, on.parent(of: r) == nil ? 0 : 22)
          }
          if scan.levels.count > 1 {
            Text("Floor \(Fmt.sf(on.floorSF)) · walls \(Fmt.sf(on.wallsNetSF)) · ceilings \(Fmt.sf(on.ceilingSF)) · baseboard \(Fmt.lf(on.baseboardLF))")
              .font(.system(size: 16)).foregroundStyle(K.muted)
          }
        }

        KCap(isDraft ? "Whole scan" : "Whole job")
        KCard {
          if let names = scan.roomsToCheck { Text("Check before using these totals: \(names)").font(.system(size: 17)).foregroundStyle(K.warn) }
          KStat("Floor", Fmt.sf(scan.floorSF))
          KStat("Walls (openings out)", Fmt.sf(scan.wallsNetSF))
          KStat("Ceilings", Fmt.sf(scan.ceilingSF))
          KStat("Drywall (walls + ceilings)", Fmt.sf(scan.drywallSF))
          KStat("Baseboard", Fmt.lf(scan.baseboardLF))
          if scan.rooms.contains(where: { $0.cabinets != nil }) {
            let c = scan.rooms.compactMap(\.cabinets)
            KStat("Cabinets, base · upper", "\(Fmt.lf(c.reduce(0) { $0 + $1.baseLF })) · \(Fmt.lf(c.reduce(0) { $0 + $1.upperLF }))")
            KStat("Countertop", Fmt.sf(c.reduce(0) { $0 + $1.counterSF }))
          }
          KStat("Doors · windows", "\(scan.rooms.reduce(0) { $0 + $1.doors.count }) · \(scan.rooms.reduce(0) { $0 + $1.windows.count })")
        }

        if isDraft {
          KButton(title: "Put it on a job", icon: "folder.badge.plus", kind: .primary) { picking = true }
          Text("Pick the job once it's in Homebase. Then you can send the measurements and the 3D model to it.")
            .font(.system(size: 15)).foregroundStyle(K.muted)
        } else {
          sendPart(scan)
        }
      }

      if let status {
        KCard { Text(status).font(.system(size: 17)).foregroundStyle(status.hasPrefix("✓") ? K.ok : K.ink) }
      }
    }
    .navigationDestination(item: $openRoom) { id in
      if let b = roomBinding(id) {
        RoomDetailView(room: b, all: scan?.rooms ?? [], model: store.modelURL(job.jobNumber, b.wrappedValue), photoURL: { store.photoURL(job.jobNumber, $0) }, addCloset: { scanCloset(of: id) }) {
          guard let s = scan else { return }
          scan = store.removeRoom(id, from: s)
          rebuildHouse()
        }
      } else {
        KScreen(title: "Room removed", leading: { openRoom = nil }) { Text("This room was removed.").foregroundStyle(K.muted) }
      }
    }
    .confirmationDialog("Remove every room on this \(isDraft ? "scan" : "job")?", isPresented: $confirmClear, titleVisibility: .visible) {
      Button("Remove all", role: .destructive) { guard var s = scan else { return }; s.rooms = []; s.houseModel = nil; s.houses = nil; store.save(s); store.forgetHouse(job.jobNumber); scan = s }
    }
    .confirmationDialog("Which level?", isPresented: $pickLevel, titleVisibility: .visible) {
      ForEach(LevelPicker.choices(scan?.levels ?? []), id: \.self) { l in Button(l) { start(l) } }
      Button("Other…") { levelText = ""; typeLevel = true }
    }
    .alert("What is the level called?", isPresented: $typeLevel) {
      TextField("Third floor, garage…", text: $levelText)
      Button("Start") { let l = LevelPicker.tidy(levelText, scan?.levels ?? []); if !l.isEmpty { start(l) } }
      Button("Cancel", role: .cancel) {}
    }
    .confirmationDialog("\(again ?? "") is already scanned", isPresented: Binding(get: { again != nil }, set: { if !$0 { again = nil } }), titleVisibility: .visible, presenting: again) { l in
      Button("Add rooms to it") { carryOn(l) }
      Button("Scan it fresh (the rooms there now stay)") { begin(l) }
      Button("Cancel", role: .cancel) {}
    }
    .alert("Next: \(upNext ?? "")", isPresented: Binding(get: { upNext != nil }, set: { if !$0 { upNext = nil } }), presenting: upNext) { l in
      Button("Start scanning") { start(l) }
      Button("Not now", role: .cancel) {}
    } message: { _ in
      Text("Go there first, stand in the first room, then start.")
    }
    .confirmationDialog("Which level in 3D?", isPresented: $pickHouse, titleVisibility: .visible) {
      ForEach(Array((scan.map { store.houseModels($0) } ?? []).enumerated()), id: \.offset) { _, h in Button(h.title) { model = ShownModel(url: h.url, title: h.title) } }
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
    .onAppear {
      if scan == nil { scan = store.scan(for: job); rebuildHouse() }
      if pending == nil && !capturing { leftovers = store.leftovers(job.jobNumber) }
    }
    .onChange(of: capturing) { outbox.scanning = capturing }
    .fullScreenCover(item: $model) { m in ModelViewer(url: m.url, title: m.title) }
    .fullScreenCover(item: $plan) { p in FloorPlanViewer(image: p.image, title: p.title) }
    .fullScreenCover(item: $walk) { w in WalkthroughViewer(data: w.data, title: w.title) }
    .sheet(isPresented: $picking) {
      JobPicker { j in picking = false; DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { picked = j } }
    }
    .fullScreenCover(isPresented: $capturing) {
      CaptureScreen(mode: captureMode, resume: captureMode == .house ? captureResume : nil, keepIn: store.unfinishedFolder(job.jobNumber), level: captureLevel, closetOf: closetOf) { result in
        capturing = false
        if let result, result.pieces.isEmpty, let next = result.nextLevel {
          status = "Nothing was measured on that level."
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { upNext = next }
          return
        }
        guard let result, !result.pieces.isEmpty else { closetOf = nil; return }
        if captureMode == .room, let id = closetOf { return keepCloset(result, of: id) }
        if captureMode == .room, let piece = result.pieces.first {
          pending = result; pending?.level = scan?.rooms.last?.level; roomName = piece.suggestedName.map(numbered) ?? ""; naming = true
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

  /// The Send button and how the last send stands.
  @ViewBuilder private func sendPart(_ scan: JobScan) -> some View {
    let sending = outbox.sending(job.jobNumber)
    KButton(title: sendTitle(sending), icon: "paperplane.fill", kind: .primary, busy: preparing || sending) { Task { await send() } }
      .disabled(preparing || (sending && outbox.isCurrent(scan)))
      .confirmationDialog("Don't send the rest of this scan? It stays on the phone.", isPresented: $confirmStop, titleVisibility: .visible) {
        Button("Don't send the rest", role: .destructive) { outbox.stop(job.jobNumber) }
      }
      // A photo got its check mark while this screen was open.
      .onReceive(store.$scans) { all in
        if let s = all[job.jobNumber] { self.scan = s }
      }
    if let report = outbox.report(scan) {
      KCard {
        Text(report).font(.system(size: 17)).foregroundStyle(report.hasPrefix("✓") ? K.ok : K.ink)
        if !sending && !outbox.left(job.jobNumber).isEmpty {
          KButton(title: "Try now", icon: "arrow.clockwise", kind: .line) { outbox.tryNow() }
          KButton(title: "Don't send the rest", kind: .plain) { confirmStop = true }
        }
      }
    }
    Text("Sends the measurements, the floor plan, the photos and the photo walkthrough to this job's Documents in Homebase and its Google Drive folder. The 3D models go to Google Drive only. Keystone on the laptop puts them in the job and the photos in CompanyCam.")
      .font(.system(size: 15)).foregroundStyle(K.muted)
  }

  private func sendTitle(_ sending: Bool) -> String {
    if preparing { return "Getting it ready…" }
    return sending ? "Sending, \(outbox.progress(job.jobNumber)) done" : "Send to Homebase"
  }

  private func leave() {
    if isDraft { dismiss() } else { close(scan?.rooms.count ?? 0, scan.map { outbox.isSent($0) } ?? false) }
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
      if let scan, scan.rooms.contains(where: { $0.level == nil }) {
        Menu("Set the level of rooms without one") {
          ForEach(LevelPicker.choices(scan.levels), id: \.self) { l in Button(l) { setLevels(l) } }
        }
      }
      if !(scan?.rooms.isEmpty ?? true) {
        Divider()
        Button(role: .destructive) { confirmClear = true } label: { Label("Remove every room", systemImage: "trash") }
      }
    } label: { KRoundLabel(icon: "ellipsis") }
  }

  /// Rooms scanned before there were levels, all at once. Their house goes with them, so it can still be added to.
  private func setLevels(_ level: String) {
    guard var s = scan else { return }
    store.migrateHouse(&s) // a house from the oldest format becomes a visit first, so it gets the level too
    for i in s.rooms.indices where s.rooms[i].level == nil { s.rooms[i].level = level }
    for i in (s.houses ?? []).indices where s.houses?[i].level == nil { s.houses?[i].level = level }
    s.refreshChecks(); store.save(s); scan = s
  }

  private func show3D() {
    guard let scan else { return }
    let houses = store.houseModels(scan)
    if houses.count > 1 { pickHouse = true; return }
    if let house = houses.first { model = ShownModel(url: house.url, title: house.title); return }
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
        s.rooms[i] = new
        // A closet goes where its room goes.
        for k in s.rooms.indices where s.rooms[k].partOf == id && s.rooms[k].id != id { s.rooms[k].level = new.level }
        // A visit goes by its rooms' level once they all agree, so carrying on with it and its 3D model do too.
        for h in (s.houses ?? []).indices {
          let id = s.houses?[h].id, on = s.rooms.filter { $0.frame != nil && $0.frame == id }.map(\.level)
          if let first = on.first, on.allSatisfy({ $0 == first }) { s.houses?[h].level = first }
        }
        s.refreshChecks(); store.save(s); scan = s
      }
    )
  }

  private var nameSheet: some View {
    NavigationStack {
      KScreen(title: "Which room was that?", leadingIcon: "trash", leading: { confirmTrash = true }) {
        KField(label: "Room name", placeholder: "Kitchen", text: $roomName)
        KCard { LevelPicker(has: scan?.levels ?? [], level: Binding(get: { pending?.level }, set: { pending?.level = $0 })) }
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
      .confirmationDialog("Throw this room away?", isPresented: $confirmTrash, titleVisibility: .visible) {
        Button("Throw it away", role: .destructive) {
          if let folder = pending?.keptIn { try? FileManager.default.removeItem(at: folder) }
          pending = nil; naming = false
        }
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

  private func keep() {
    guard let result = pending else { return }
    let r = store.add(result, to: scan ?? store.scan(for: job), name: roomName.trimmingCharacters(in: .whitespaces))
    scan = r.scan
    pending = nil; naming = false; status = r.note
    leftovers = store.leftovers(job.jobNumber)
  }

  /// A whole-house scan: every room named from what Apple thought it was (rename any of them), and the house model.
  private func keepHouse(_ result: CaptureResult) {
    let r = store.add(result, to: scan ?? store.scan(for: job))
    scan = r.scan; status = r.note
    leftovers = store.leftovers(job.jobNumber)
    if result.house == nil { rebuildHouse() }
    // He tapped New level: it starts once the scanner has closed, and only when this level is safely saved.
    if let next = result.nextLevel, r.note != ScanStore.fullPhone {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { upNext = next }
    }
  }

  // MARK: - Levels and closets

  /// The levels that can be carried on with ("" is a house scanned before there were levels).
  private var resumable: [String] {
    guard let scan, !scan.rooms.isEmpty else { return [] }
    var out: [String] = []
    for l in LevelPicker.choices(scan.levels + (scan.houses ?? []).compactMap(\.level)) + [""] where !out.contains(l) && store.canResumeHouse(job.jobNumber, l.isEmpty ? nil : l) { out.append(l) }
    return out
  }

  /// A level he picked: scanned fresh, unless it's already there and he'd rather add to it.
  private func start(_ level: String) {
    if store.canResumeHouse(job.jobNumber, level) {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { again = level } // after the question that was up has closed
    } else {
      begin(level)
    }
  }

  private func begin(_ level: String?) {
    closetOf = nil; captureResume = nil; captureLevel = level; captureMode = .house
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { capturing = true }
  }

  private func carryOn(_ level: String?) {
    let place = store.houseResume(job.jobNumber, level)
    scan = store.scans[job.jobNumber] ?? scan
    guard let place else { status = "The earlier scan can't be opened to carry on with. Its rooms are kept. Use Scan a level for the rest."; return }
    closetOf = nil; captureResume = place; captureLevel = level; captureMode = .house
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { capturing = true }
  }

  private func rowText(_ r: RoomScan, in scan: JobScan) -> String {
    let closets = scan.closets(of: r)
    let with = closets.isEmpty ? "" : " (\(Fmt.sf(closets.reduce(r.floorAreaSF) { $0 + $1.floorAreaSF })) with closet\(closets.count == 1 ? "" : "s"))"
    return "\(Fmt.sf(r.floorAreaSF)) floor\(with) · ceiling \(Fmt.len(r.ceilingHeightFt, units)) · \(r.doors.count) door\(r.doors.count == 1 ? "" : "s") · \(r.windows.count) window\(r.windows.count == 1 ? "" : "s")"
  }

  /// A closet scanned from its room's page: measured on its own, counted with the room.
  private func scanCloset(of id: UUID) {
    closetOf = id; captureResume = nil; captureLevel = scan?.rooms.first { $0.id == id }?.level; captureMode = .room
    openRoom = nil
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { capturing = true }
  }

  private func keepCloset(_ result: CaptureResult, of id: UUID) {
    closetOf = nil
    let now = scan ?? store.scan(for: job), had = Set(now.rooms.map(\.id))
    let r = store.add(result, to: now, name: "\(now.rooms.first { $0.id == id }?.name ?? "Room") closet")
    var s = r.scan
    for i in s.rooms.indices where !had.contains(s.rooms[i].id) { s.rooms[i].partOf = id }
    let saved = store.save(s)
    scan = s; status = saved ? r.note : ScanStore.fullPhone
    leftovers = store.leftovers(job.jobNumber)
  }

  /// A room was taken out of the house, a scan was recovered, or the house couldn't be put together (or Keystone was
  /// closed before it was): its 3D model is built again in the background. Does nothing when every model is up to date.
  private func rebuildHouse() {
    let n = job.jobNumber
    Task { if let s = await store.rebuildHouses(n), job.jobNumber == n { scan = s } }
  }

  /// A no-job scan goes onto the job picked (and is sent, if asked).
  private func attach(send andSend: Bool) {
    guard let j = picked, let s = scan else { return }
    picked = nil
    scan = store.move(s, to: j)
    job = j
    leftovers = store.leftovers(j.jobNumber)
    status = "✓ Put on \(j.name.isEmpty ? "#\(j.jobNumber)" : j.name)."
    if andSend { Task { await send() } }
  }

  /// Hands the scan to the outbox, which keeps the files on the phone until they have all gone (Outbox.swift).
  private func send() async {
    guard SetupStore.load() != nil else { status = "This iPhone isn't connected to Keystone. Connect it from Settings in Keystone."; return }
    preparing = true; status = nil
    defer { preparing = false }
    try? await Task.sleep(nanoseconds: 50_000_000) // so the button says so while the documents are drawn
    guard let scan else { return }
    let problems = outbox.send(scan, job: job)
    if !problems.isEmpty { status = "These couldn't be got ready to send: \(problems.joined(separator: "; ")). If the phone is full, free up some space, then Send again." }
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
  var all: [RoomScan] = []
  let model: URL?
  var photoURL: (RoomScan.Photo) -> URL? = { _ in nil }
  var addCloset: () -> Void = {}
  let delete: () -> Void

  @State private var shown: ShownModel?
  @State private var plan: ShownPlan?
  @State private var editingHeight = false
  @State private var heightText = ""
  @State private var confirmDelete = false
  @State private var adding: RoomScan.Extra?
  @State private var viewing: RoomScan.Photo?
  @State private var sizing: SizeEdit?
  @State private var confirmUnfix = false

  private var closets: [RoomScan] { all.filter { $0.partOf == room.id && $0.id != room.id } }
  private var parent: RoomScan? { room.partOf.flatMap { id in all.first { $0.id == id && $0.id != room.id } } }
  /// Rooms this one could be a closet of (not one that is a closet itself).
  private var couldHold: [RoomScan] { all.filter { $0.id != room.id && $0.partOf == nil } }

  var body: some View {
    KScreen(title: room.name, subtitle: "\(Fmt.sf(room.floorAreaSF)) floor", leading: { dismiss() }) {
      KField(label: "Room name", placeholder: "Room name", text: $room.name)
      HStack(spacing: 10) {
        if let model { KButton(title: "3D view", icon: "cube", kind: .line) { shown = ShownModel(url: model, title: room.name) } }
        KButton(title: "Floor plan", icon: "square.grid.3x3", kind: .line) {
          plan = ShownPlan(image: (room.photos ?? []).isEmpty ? FloorPlan.image(JobScan(jobNumber: 0, jobName: room.name, address: "", rooms: [room])) : Walkthrough.plan(FloorPlan.spun(room, Levels.turn([room]))).image, title: room.name)
        }
      }

      KCard {
        LevelPicker(has: all.compactMap(\.level).filter { !$0.isEmpty }.reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }, level: $room.level)
        if closets.isEmpty && !couldHold.isEmpty {
          Menu {
            ForEach(couldHold) { r in Button(r.name) { room.partOf = r.id; if r.level != nil { room.level = r.level } } }
            if room.partOf != nil { Button("None, it's its own room") { room.partOf = nil } }
          } label: {
            HStack {
              Text("Closet of").font(.system(size: 17)).foregroundStyle(K.muted)
              Spacer()
              Text(parent?.name ?? "Not a closet").font(.system(size: 17, weight: .medium)).foregroundStyle(K.ink)
              Image(systemName: "chevron.up.chevron.down").font(.system(size: 14)).foregroundStyle(K.accent)
            }
            .contentShape(Rectangle())
          }
        }
        if !closets.isEmpty {
          Text("With \(closets.map(\.name).joined(separator: ", ")): \(room.withClosets(closets))").font(.system(size: 16)).foregroundStyle(K.ink)
        }
      }
      if parent == nil && RoomCaptureSession.isSupported { KButton(title: "Add a closet to this room", icon: "door.left.hand.closed", kind: .line) { addCloset() } }

      RoomChecks(room: $room)

      KCap("Size")
      KCard {
        KStat("Floor", Fmt.sf(room.floorAreaSF))
        KStat(room.hasSlope && room.ceilingTyped != true ? "Ceiling (flat area)" : "Ceiling", Fmt.sf(room.ceilingAreaSF))
        Button { heightText = Fmt.decimal(room.ceilingHeightFt); editingHeight = true } label: {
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

      if let c = room.cabinets {
        KCap("Cabinets and countertop")
        KCard {
          KEdit("Base cabinets", String(format: "%.1f LF", c.baseLF)) { sizing = .cabinets }
          KEdit("Upper cabinets", String(format: "%.1f LF", c.upperLF)) { sizing = .cabinets }
          if c.tallLF > 0 { KEdit("Full-height cabinets", String(format: "%.1f LF", c.tallLF)) { sizing = .cabinets } }
          KEdit("Countertop", String(format: "%.1f SF", c.counterSF)) { sizing = .cabinets }
          Text(c.typed == true ? "Typed by you." : "Worked out from the cabinets the scanner saw. Check it against the room.").font(.system(size: 15)).foregroundStyle(K.muted)
        }
      }

      if let fixed = room.fixed, !fixed.isEmpty {
        KCap("Put right by hand")
        KCard {
          ForEach(Array(fixed.enumerated()), id: \.offset) { _, f in Text(f).font(.system(size: 16)).foregroundStyle(K.ink) }
          Text("The 3D model still shows the scanner's sizes.").font(.system(size: 15)).foregroundStyle(K.muted)
          KButton(title: "Go back to the scanner's sizes", icon: "arrow.uturn.backward", kind: .line) { confirmUnfix = true }
        }
      }

      KCap("Walls (\(room.walls.count)), tap one to fix it")
      KCard {
        ForEach(Array(room.walls.enumerated()), id: \.offset) { i, w in
          KEdit("Wall \(i + 1)\(w.curved == true ? " · curved" : "")\(w.areaSF != nil ? " · shaped top" : "")", "\(Fmt.len(w.lengthFt, units)) × \(Fmt.len(w.heightFt, units)) · \(Fmt.sf(w.areaSF ?? w.lengthFt * w.heightFt))") { sizing = .wall(i) }
        }
      }

      let ow = room.doors + room.windows + room.openings
      if !ow.isEmpty {
        KCap("Doors, windows and openings (\(ow.count))")
        KCard {
          ForEach(Array(ow.enumerated()), id: \.offset) { i, o in
            KEdit(o.kind.capitalized + (room.wallNumber(of: o).map { " · wall \($0)" } ?? ""), "\(Fmt.len(o.widthFt, units)) × \(Fmt.len(o.heightFt, units))") { sizing = .hole(i) }
          }
        }
      }
      if !room.walls.isEmpty { KButton(title: "Add a door or window", icon: "plus", kind: .line) { sizing = .hole(nil) } }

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
    .sheet(item: $sizing) { e in SizeForm(room: $room, edit: e) }
    .confirmationDialog("Go back to the scanner's sizes?", isPresented: $confirmUnfix, titleVisibility: .visible) {
      Button("Go back", role: .destructive) { room.unfix() }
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
      TextField("8.0", text: $heightText).keyboardType(.numbersAndPunctuation)
      Button("Save") { if let v = Measure.parseFeet(heightText), v > 3, v < 40 { room.setCeiling(v) } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Every wall gets this height; under a slope they all move by the same amount, so the slope stays. Type 8' 3\" or 8.25.")
    }
    .confirmationDialog("Remove \(room.name)?", isPresented: $confirmDelete, titleVisibility: .visible) {
      Button("Remove", role: .destructive) { dismiss(); DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { delete() } }
    }
  }
}

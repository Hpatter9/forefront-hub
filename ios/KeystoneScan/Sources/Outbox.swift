import CryptoKit
import SwiftUI
import UIKit

/// One file waiting to go: a scan's measurements, floor plan, 3D models, photos and scope walk, or a photo from Add
/// photos. The file itself waits in Documents/outbox under `name`. The name is also its one-time key in Homebase and
/// what Google Drive is checked for, so trying again never adds a second copy.
struct OutItem: Codable, Identifiable {
  let name: String
  let title: String
  let mime: String
  /// Homebase Documents' kind: "scope" or "photo".
  let docKind: String
  /// Where it goes in the job's Google Drive folder.
  let folder: String
  let jobNumber: Int
  let jobId: String
  let jobName: String
  let fromScan: Bool
  /// The scan photo it is (its id), so the photo gets its check mark.
  let photo: String?
  /// Done with each place (also when it doesn't go there: `drive` with no Google sign-in, `homebase` for a 3D model).
  var homebase: Bool
  var drive: Bool
  /// Why the last try didn't work.
  var homebaseWhy: String? = nil
  var driveWhy: String? = nil
  var tries = 0
  var id: String { name }
}

/// What has gone of one job's scan. The names stay the same until the rooms change, so Send again sends only what's
/// missing; a changed scan goes as a new set.
struct OutRecord: Codable {
  struct Went: Codable {
    var name: String
    var homebase = false
    var drive = false
  }
  var stamp: String
  var signature: String
  var wantsDrive: Bool
  /// The measurements, floor plan, models and scope walk, by file name.
  var files: [String: Went] = [:]
  /// The photos, by photo id: each keeps the name it first went under, whatever the room is called later.
  var photos: [String: Went] = [:]
  /// Scanned before the app kept this record: nobody knows whether it was sent, so it isn't called unsent.
  var assumed = false
  /// He chose not to send the rest.
  var stopped = false
  var sentAt: Date? = nil
}

/// Keeps the app running a little longer when it leaves the screen, to finish something. `end` it when done.
@MainActor final class Hold {
  private var id = UIBackgroundTaskIdentifier.invalid
  init(_ name: String) {
    id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in self?.end() }
  }
  func end() {
    guard id != .invalid else { return }
    UIApplication.shared.endBackgroundTask(id)
    id = .invalid
  }
}

/// Everything on its way out of the phone. It's saved on the phone first and taken off only when it has arrived;
/// Homebase and Google Drive are worked through separately, so one being down doesn't hold up the other. What doesn't
/// go is tried again by itself: when the app opens or comes back to the front, and every so often while it's open.
@MainActor final class Outbox: ObservableObject {
  private struct Saved: Codable {
    var items: [OutItem] = []
    var records: [Int: OutRecord] = [:]
  }
  private enum Content { case data(() throws -> Data), file(URL) }
  private struct Piece { let name: String; let title: String; let mime: String; let docKind: String; let folder: String; let photo: String?; let content: Content }

  @Published private(set) var items: [OutItem] = []
  @Published private(set) var records: [Int: OutRecord] = [:]
  @Published private(set) var busy = false

  private var store: ScanStore?
  /// Called when what's still on the phone may have changed.
  var changed: @MainActor () -> Void = {}
  /// The scanner is open: it keeps the screen awake itself.
  var scanning = false {
    didSet {
      if scanning { return }
      Task {
        try? await Task.sleep(nanoseconds: 1_000_000_000) // once the scanner has put its own setting back
        keepAwake()
      }
    }
  }

  private var again = false
  private var fails = 0
  private var retry: Task<Void, Never>?

  private var folder: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("outbox", isDirectory: true) }
  private var stateFile: URL { folder.appendingPathComponent("outbox.json") }
  private func staged(_ name: String) -> URL { folder.appendingPathComponent("files", isDirectory: true).appendingPathComponent(name) }

  // MARK: - Kept on the phone

  func start(_ scans: ScanStore) {
    store = scans
    let dec = JSONDecoder(); dec.dateDecodingStrategy = .iso8601
    if FileManager.default.fileExists(atPath: stateFile.path) {
      if let d = try? Data(contentsOf: stateFile), let s = try? dec.decode(Saved.self, from: d) {
        items = s.items; records = s.records
        skipHomebaseForModels()
        return
      }
      // Unreadable: set aside, never written over.
      try? FileManager.default.moveItem(at: stateFile, to: folder.appendingPathComponent("outbox.damaged-\(Int(Date().timeIntervalSince1970)).json"))
    }
    // The first time: scans made with an earlier version may well have been sent. (Photos taken and none of them
    // sent means it wasn't.)
    for s in scans.everything() where s.jobNumber > 0 && !s.rooms.isEmpty {
      let photos = s.rooms.flatMap { $0.photos ?? [] }
      if !photos.isEmpty && !photos.contains(where: { $0.sent == true }) { continue }
      records[s.jobNumber] = OutRecord(stamp: "", signature: Self.signature(s), wantsDrive: false, assumed: true)
    }
    save()
  }

  /// 3D models go to Google Drive only, never Homebase (Hunter's choice).
  private static func driveOnly(_ name: String) -> Bool { name.lowercased().hasSuffix(".usdz") }

  /// Models left waiting for Homebase by an earlier version of the app stop waiting for it. One that still has to go to
  /// Google Drive stays in line for that.
  private func skipHomebaseForModels() {
    var touched = false
    for i in items.indices where Self.driveOnly(items[i].name) && !items[i].homebase {
      items[i].homebase = true
      items[i].homebaseWhy = nil
      touched = true
    }
    for n in Array(records.keys) {
      guard var r = records[n] else { continue }
      let models = r.files.keys.filter { Self.driveOnly($0) && r.files[$0]?.homebase == false }
      if models.isEmpty { continue }
      for k in models { r.files[k]?.homebase = true }
      if r.sentAt == nil && gone(r) { r.sentAt = Date() }
      records[n] = r
      touched = true
    }
    guard touched else { return }
    drop(items.filter { $0.homebase && $0.drive })
    save()
  }

  private func save() {
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let e = JSONEncoder(); e.outputFormatting = [.sortedKeys]; e.dateEncodingStrategy = .iso8601
    try? e.encode(Saved(items: items, records: records)).write(to: stateFile, options: .atomic)
  }

  /// Puts a copy of the file with the ones waiting (a link to the same file when it's already on the phone: no space).
  private func stage(_ name: String, _ content: Content) throws {
    let to = staged(name), fm = FileManager.default
    try fm.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
    if fm.fileExists(atPath: to.path) { try fm.removeItem(at: to) }
    switch content {
    case .data(let make): try make().write(to: to, options: .atomic)
    case .file(let from):
      do { try fm.linkItem(at: from, to: to) } catch { try fm.copyItem(at: from, to: to) }
    }
  }

  private func drop(_ gone: [OutItem]) {
    let ids = Set(gone.map(\.id))
    items.removeAll { ids.contains($0.id) }
    for i in gone { try? FileManager.default.removeItem(at: staged(i.name)) }
  }

  // MARK: - A scan

  /// The scan as it stands, whatever has been sent of it. What the app works out or keeps for itself (the warnings, which
  /// visit a room was scanned on) doesn't count: that can change when a scan is only opened.
  static func signature(_ scan: JobScan) -> String {
    let e = JSONEncoder(); e.dateEncodingStrategy = .iso8601
    guard let d = try? e.encode(scan), var all = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return "" }
    all.removeValue(forKey: "houses")
    // Every visit's 3D model is sent, so a newly built one counts.
    let models: [String] = scan.houses.map { $0.compactMap(\.model) } ?? [scan.houseModel].compactMap { $0 }
    all["houseModels"] = models
    let rooms = all["rooms"] as? [[String: Any]] ?? []
    all["rooms"] = rooms.map { room -> [String: Any] in
      var kept = room
      for k in ["check", "pieces", "frame", "floorFt", "scanned"] { kept.removeValue(forKey: k) }
      // Worked out by the app, unless he typed them.
      if (room["cabinets"] as? [String: Any])?["typed"] == nil { kept.removeValue(forKey: "cabinets") }
      if let photos = room["photos"] as? [[String: Any]] { kept["photos"] = photos.map { p -> [String: Any] in p.filter { $0.key != "sent" } } }
      return kept
    }
    let plain = (try? JSONSerialization.data(withJSONObject: all, options: [.sortedKeys])) ?? d
    return SHA256.hash(data: plain).map { String(format: "%02x", $0) }.joined()
  }

  private static func safe(_ s: String) -> String {
    let t = s.replacingOccurrences(of: "[^A-Za-z0-9]+", with: "-", options: .regularExpression)
    return t.isEmpty || t == "-" ? "Room" : t
  }

  private static func newStamp() -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyyMMdd-HHmmss"
    return f.string(from: Date())
  }

  /// Every file a scan sends, under the record's names.
  private func pieces(_ scan: JobScan, _ job: Job, _ rec: OutRecord, _ store: ScanStore) -> [Piece] {
    let n = job.jobNumber, base = "room-scan-\(n)-\(rec.stamp)"
    var out: [Piece] = []
    out.append(Piece(name: "\(base).json", title: "Room measurements (Keystone)", mime: "application/json", docKind: "scope", folder: "sketch", photo: nil, content: .data({
      let e = JSONEncoder(); e.outputFormatting = [.prettyPrinted, .sortedKeys]; e.dateEncodingStrategy = .iso8601
      return try e.encode(scan)
    })))
    out.append(Piece(name: "\(base).png", title: "Floor plan (Keystone)", mime: "image/png", docKind: "scope", folder: "sketch", photo: nil, content: .data({
      guard let png = FloorPlan.image(scan).pngData() else { throw NSError(domain: "Scan", code: 1, userInfo: [NSLocalizedDescriptionKey: "Couldn't draw the floor plan."]) }
      return png
    })))
    // A house on several levels: a plan of each as well, for the estimate's sketch page of that level.
    if scan.levels.count > 1 {
      var had: Set<String> = []
      for level in scan.levels where !level.isEmpty {
        var file = Self.safe(level), i = 2
        while had.contains(file.lowercased()) { file = "\(Self.safe(level))-\(i)"; i += 1 }
        had.insert(file.lowercased())
        out.append(Piece(name: "\(base)-\(file).png", title: "Floor plan, \(level) (Keystone)", mime: "image/png", docKind: "scope", folder: "sketch", photo: nil, content: .data({
          guard let png = FloorPlan.image(scan.on(level)).pngData() else { throw NSError(domain: "Scan", code: 1, userInfo: [NSLocalizedDescriptionKey: "Couldn't draw the floor plan."]) }
          return png
        })))
      }
    }
    let usdz = "model/vnd.usdz+zip"
    // Two rooms with one name: Bedroom, then Bedroom-2.
    var taken: Set<String> = Set(["whole-house"] + store.houseModels(scan).map(\.file))
    for r in scan.rooms {
      guard let u = store.modelURL(n, r) else { continue }
      let name = Self.safe(r.name)
      var file = name, i = 2
      while taken.contains(file.lowercased()) { file = "\(name)-\(i)"; i += 1 }
      taken.insert(file.lowercased())
      out.append(Piece(name: "\(base)-\(file).usdz", title: "\(r.name) in 3D (Keystone)", mime: usdz, docKind: "scope", folder: "sketch", photo: nil, content: .file(u)))
    }
    for house in store.houseModels(scan) {
      out.append(Piece(name: "\(base)-\(house.file).usdz", title: "\(house.title) in 3D (Keystone)", mime: usdz, docKind: "scope", folder: "sketch", photo: nil, content: .file(house.url)))
    }
    // Photos from the scan, each once: field photos, which Keystone on the PC files with the job's photos and sends
    // on to CompanyCam. The name carries when it was taken, the room, and the photo's own id.
    for r in scan.rooms {
      for (i, p) in (r.photos ?? []).enumerated() {
        guard let u = store.photoURL(n, p) else { continue }
        let id = p.id.uuidString
        let name = rec.photos[id]?.name ?? "field-photo-scan-\(n)-\(Int(p.takenAt.timeIntervalSince1970))-\(Self.safe(r.name))\(p.important == true ? "-IMPORTANT" : "")-\(i + 1)-id\(id.prefix(8).lowercased()).jpg"
        out.append(Piece(name: name, title: "\(r.name) photo (Keystone scan)", mime: "image/jpeg", docKind: "photo", folder: "photos/field", photo: id, content: .file(u)))
      }
    }
    // The scope walk document: every room's sketch and measurements, with its photos pinned where they were taken.
    // It sits in Homebase Documents for the office and mitigation.
    out.append(Piece(name: "scope-walk-\(n)-\(rec.stamp).pdf", title: "Scope walk: sketch, measurements and photos (Keystone)", mime: "application/pdf", docKind: "scope", folder: "sketch", photo: nil, content: .data({
      Walkthrough.pdf(scan) { store.photoURL(n, $0) }
    })))
    return out
  }

  /// Puts a scan's files with the ones to send (only what hasn't gone, when the scan hasn't changed) and starts
  /// sending. Hands back what couldn't be saved to send.
  func send(_ shown: JobScan, job: Job) -> [String] {
    guard let store else { return [] }
    let scan = store.scans[job.jobNumber] ?? shown // as saved
    let n = job.jobNumber, sig = Self.signature(scan), hasDrive = DriveClient() != nil
    var rec: OutRecord
    if let r = records[n], r.signature == sig, !r.assumed {
      rec = r
    } else {
      rec = OutRecord(stamp: Self.newStamp(), signature: sig, wantsDrive: hasDrive, photos: records[n]?.photos ?? [:])
      // An older set of measurements still waiting is replaced by this one. (Its photos still go, below.)
      drop(items.filter { $0.fromScan && $0.jobNumber == n && $0.photo == nil })
    }
    rec.wantsDrive = hasDrive
    rec.stopped = false
    // A photo he has removed since doesn't go, and isn't waited for.
    let have = Set(scan.rooms.flatMap { $0.photos ?? [] }.map { $0.id.uuidString })
    drop(items.filter { i in i.fromScan && i.jobNumber == n && i.photo.map { !have.contains($0) } ?? false })
    for id in Array(rec.photos.keys) where !have.contains(id) { rec.photos[id] = nil }
    // Photos sent before the app kept this record have gone: under a new name they'd be added a second time.
    for p in scan.rooms.flatMap({ $0.photos ?? [] }) where p.sent == true && rec.photos[p.id.uuidString] == nil {
      rec.photos[p.id.uuidString] = OutRecord.Went(name: p.file, homebase: true, drive: true)
    }
    var problems: [String] = []
    for piece in pieces(scan, job, rec, store) {
      let went: OutRecord.Went
      if let p = piece.photo {
        went = rec.photos[p] ?? OutRecord.Went(name: piece.name)
        rec.photos[p] = went
      } else {
        went = rec.files[piece.name] ?? OutRecord.Went(name: piece.name, homebase: Self.driveOnly(piece.name))
        rec.files[piece.name] = went
      }
      if went.homebase && (went.drive || !hasDrive) { continue }
      if let i = items.firstIndex(where: { $0.id == piece.name }) {
        items[i].drive = went.drive || !hasDrive
        items[i].tries = 0
        continue
      }
      do {
        try stage(piece.name, piece.content)
        items.append(OutItem(name: piece.name, title: piece.title, mime: piece.mime, docKind: piece.docKind, folder: piece.folder, jobNumber: n, jobId: job.id, jobName: job.name, fromScan: true, photo: piece.photo, homebase: went.homebase, drive: went.drive || !hasDrive))
      } catch {
        problems.append("\(Self.plain(piece.title)) (\(error.localizedDescription))")
      }
    }
    records[n] = rec
    save()
    changed()
    fails = 0
    pump()
    return problems
  }

  /// Gives up on what hasn't gone of a job's scan (the scan stays on the phone; Send tries again).
  func stop(_ n: Int) {
    drop(items.filter { $0.fromScan && $0.jobNumber == n })
    records[n]?.stopped = true
    save()
    changed()
  }

  // MARK: - Add photos

  /// Keeps one photo to send. Hands back its name; throws when it couldn't be saved on the phone.
  func add(photo image: UIImage, job: Job, title: String, number: Int) throws -> String {
    guard let jpg = Photos.shrink(image) else { throw PhotoError.unreadable }
    let name = "field-photo-\(Int(Date().timeIntervalSince1970 * 1000))-\(number)-id\(UUID().uuidString.prefix(8).lowercased()).jpg"
    try stage(name, .data({ jpg }))
    items.append(OutItem(name: name, title: title, mime: "image/jpeg", docKind: "photo", folder: "photos/field", jobNumber: job.jobNumber, jobId: job.id, jobName: job.name, fromScan: false, photo: nil, homebase: false, drive: true))
    save()
    return name
  }

  /// Waits until each of these has gone or been tried.
  func tried(_ names: [String]) async {
    while busy && items.contains(where: { names.contains($0.id) && !$0.homebase && $0.homebaseWhy == nil }) {
      try? await Task.sleep(nanoseconds: 300_000_000)
    }
  }

  // MARK: - Sending

  /// The app is back in front, or he pressed Try now.
  func tryNow() {
    fails = 0
    pump()
  }

  /// Tries everything that's waiting, once.
  func pump() {
    if busy { again = true; return }
    guard !items.isEmpty else { return }
    busy = true
    again = false
    retry?.cancel()
    retry = nil
    let hold = Hold("Send to Homebase")
    keepAwake()
    Task {
      async let homebase: Void = toHomebase()
      async let drive: Void = toDrive()
      _ = await (homebase, drive)
      busy = false
      if items.isEmpty {
        fails = 0
      } else if again {
        pump()
      } else {
        // Half a minute, then longer and longer, up to every 10 minutes while the app is open.
        fails += 1
        let wait = min(600.0, 30.0 * pow(2.0, Double(min(fails, 6) - 1)))
        retry = Task {
          try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
          if !Task.isCancelled { pump() }
        }
      }
      keepAwake()
      changed()
      hold.end()
    }
  }

  /// The screen stays on while files are going, so the phone doesn't lock partway.
  private func keepAwake() {
    if scanning { return }
    UIApplication.shared.isIdleTimerDisabled = busy
  }

  /// The next file for one place that hasn't been tried this time: photos from Add photos first (the phone has the only
  /// copy), then the ones tried least.
  private func next(homebase: Bool, _ tried: Set<String>) -> OutItem? {
    let left = items.filter { !(homebase ? $0.homebase : $0.drive) && !tried.contains($0.id) }
    return left.first { !$0.fromScan && $0.tries == 0 } ?? left.min { $0.tries < $1.tries }
  }

  private func toHomebase() async {
    guard let setup = SetupStore.load() else { return park(homebase: true, "this phone isn't connected to Keystone; connect it from Settings") }
    let hb = HomebaseClient(setup: setup)
    var tried = Set<String>(), misses = 0
    var jobs: [String: Job] = [:]
    while let item = next(homebase: true, tried) {
      tried.insert(item.id)
      guard let data = read(item) else { continue }
      do {
        let key = "\(item.jobNumber) \(item.jobId)"
        if jobs[key] == nil { jobs[key] = try await hb.resolve(Job(id: item.jobId, jobNumber: item.jobNumber, name: item.jobName, address: "", stage: "")) }
        guard let target = jobs[key] else { continue }
        try await hb.upload(job: target, fileName: item.name, mime: item.mime, data: data, title: item.title, kind: item.docKind)
        misses = 0
        went(item.id, homebase: true)
      } catch {
        misses += 1
        missed(item.id, homebase: true, error)
        // Signed out, or nothing is getting through: the rest waits for the next try.
        if (error as NSError).code == 401 || misses >= 3 { return park(homebase: true, Self.why(error)) }
      }
    }
  }

  private func toDrive() async {
    guard items.contains(where: { !$0.drive }) else { return }
    guard let drive = DriveClient() else { return park(homebase: false, "this phone has no Google sign-in; connect it again from the laptop") }
    var tried = Set<String>(), misses = 0
    var folders: [Int: String] = [:]
    var places: [String: (id: String, names: Set<String>)] = [:]
    while let item = next(homebase: false, tried) {
      tried.insert(item.id)
      guard let data = read(item) else { continue }
      do {
        let key = "\(item.jobNumber)/\(item.folder)"
        if places[key] == nil {
          if folders[item.jobNumber] == nil { folders[item.jobNumber] = try await drive.jobFolder(number: item.jobNumber, name: item.jobName) }
          guard let jobFolder = folders[item.jobNumber] else { continue }
          places[key] = try await drive.place(item.folder, in: jobFolder)
        }
        guard let place = places[key] else { continue }
        // Already there under this name: nothing to add.
        if !place.names.contains(item.name) {
          try await drive.upload(name: item.name, mime: item.mime, data: data, to: place.id)
          places[key]?.names.insert(item.name)
        }
        misses = 0
        went(item.id, homebase: false)
      } catch {
        misses += 1
        missed(item.id, homebase: false, error)
        if (error as NSError).code == 401 || misses >= 3 { return park(homebase: false, Self.why(error)) }
      }
    }
  }

  private func read(_ item: OutItem) -> Data? {
    let u = staged(item.name)
    if let d = try? Data(contentsOf: u, options: .mappedIfSafe) { return d }
    if !FileManager.default.fileExists(atPath: u.path) { drop([item]); save() }
    return nil
  }

  /// One file arrived.
  private func went(_ id: String, homebase: Bool) {
    guard let i = items.firstIndex(where: { $0.id == id }) else { return }
    if homebase { items[i].homebase = true; items[i].homebaseWhy = nil } else { items[i].drive = true; items[i].driveWhy = nil }
    let item = items[i], n = item.jobNumber
    if item.fromScan {
      if let p = item.photo {
        if homebase { records[n]?.photos[p]?.homebase = true } else { records[n]?.photos[p]?.drive = true }
      } else {
        if homebase { records[n]?.files[id]?.homebase = true } else { records[n]?.files[id]?.drive = true }
      }
      if let r = records[n], gone(r) { records[n]?.sentAt = Date() }
    }
    let done = item.homebase && item.drive
    if done { drop([item]) }
    save()
    // Only the photo's own check mark is changed: the rooms may have been edited since Send was pressed.
    if homebase, item.fromScan, let p = item.photo { store?.markSent(n, photo: p) }
    if done { changed() }
  }

  private func missed(_ id: String, homebase: Bool, _ error: Error) {
    guard let i = items.firstIndex(where: { $0.id == id }) else { return }
    if homebase { items[i].homebaseWhy = Self.why(error) } else { items[i].driveWhy = Self.why(error) }
    items[i].tries += 1
    save()
  }

  /// Nothing more can go to this place for now.
  private func park(homebase: Bool, _ why: String) {
    for i in items.indices {
      if homebase { if !items[i].homebase { items[i].homebaseWhy = why } } else { if !items[i].drive { items[i].driveWhy = why } }
    }
    save()
  }

  private static func why(_ error: Error) -> String {
    if let e = error as? URLError {
      let offline: [URLError.Code] = [.notConnectedToInternet, .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost, .dnsLookupFailed]
      if offline.contains(e.code) { return "no connection" }
    }
    return error.localizedDescription.trimmingCharacters(in: CharacterSet(charactersIn: " ."))
  }

  private static func plain(_ title: String) -> String {
    title.replacingOccurrences(of: " (Keystone scan)", with: "").replacingOccurrences(of: " (Keystone)", with: "")
  }

  // MARK: - How it's going

  private func gone(_ r: OutRecord) -> Bool {
    let all = Array(r.files.values) + Array(r.photos.values)
    return !r.files.isEmpty && all.allSatisfy { $0.homebase && ($0.drive || !r.wantsDrive) }
  }

  /// A job's scan files still waiting.
  func left(_ n: Int) -> [OutItem] { items.filter { $0.fromScan && $0.jobNumber == n } }

  func sending(_ n: Int) -> Bool { busy && !left(n).isEmpty }

  /// This scan, as it is now, is the one that was last sent (or is being sent).
  func isCurrent(_ scan: JobScan) -> Bool {
    guard let r = records[scan.jobNumber], !r.assumed else { return false }
    return r.signature == Self.signature(scan)
  }

  /// Every file of this scan, as it is now, has gone.
  func isSent(_ scan: JobScan) -> Bool {
    guard let r = records[scan.jobNumber], !r.assumed, gone(r) else { return false }
    return r.signature == Self.signature(scan)
  }

  /// "4 of 17"
  func progress(_ n: Int) -> String {
    guard let r = records[n] else { return "" }
    let all = Array(r.files.values) + Array(r.photos.values)
    return "\(all.filter { $0.homebase && ($0.drive || !r.wantsDrive) }.count) of \(all.count)"
  }

  /// How a job's scan stands, in plain words; nil when it was never sent.
  func report(_ scan: JobScan) -> String? {
    let n = scan.jobNumber
    guard let r = records[n], !r.assumed else { return nil }
    let waiting = left(n)
    if !waiting.isEmpty {
      if busy { return "Sending: \(progress(n)) done. You can leave this screen; it finishes by itself. If you leave Keystone before it's done, it carries on when you come back." }
      var lines: [String] = waiting.prefix(6).map { i -> String in
        var bits: [String] = []
        if !i.homebase { bits.append("not in Homebase" + (i.homebaseWhy.map { " (\($0))" } ?? "")) }
        if !i.drive { bits.append("not in Google Drive" + (i.driveWhy.map { " (\($0))" } ?? "")) }
        return "\(Self.plain(i.title)): \(bits.joined(separator: ", "))"
      }
      if waiting.count > 6 { lines.append("…and \(waiting.count - 6) more") }
      return "Not everything went. Still to go:\n" + lines.joined(separator: "\n") + "\nThese are kept on the phone and go by themselves while Keystone is open and there's signal."
    }
    let when = (r.sentAt ?? Date()).formatted(date: .abbreviated, time: .shortened)
    if !isCurrent(scan) { return "Changed since it was sent. Send it again so the office has this version." }
    guard gone(r) else { return "Some of this wasn't sent. Send to Homebase sends the rest." }
    var said = "✓ Sent \(when): \(scan.rooms.count) room\(scan.rooms.count == 1 ? "" : "s"), in Homebase"
    let models = r.files.keys.contains { Self.driveOnly($0) }
    if r.wantsDrive {
      said += " and the job's Google Drive folder." + (models ? " The 3D models are in Google Drive only." : "")
    } else {
      said += ". Not in Google Drive\(models ? ", so the 3D models are only on this phone" : ""): this phone has no Google sign-in (connect it again from the laptop)."
    }
    if !r.photos.isEmpty { said += " The photos go on to CompanyCam from Keystone." }
    return said
  }

  /// What's still on the phone, for the Keystone screens: [{kind: "scan"|"photo", job, name, count}] as text.
  /// A scan that isn't on a job yet has job 0.
  func unsentText() -> String {
    var out: [[String: Any]] = []
    var listed = Set<Int>()
    for s in store?.everything() ?? [] {
      let n = s.jobNumber
      let unfinished = !(store?.leftovers(n).isEmpty ?? true) // a scan that stopped partway and hasn't been recovered
      if s.rooms.isEmpty && !unfinished { continue }
      if !unfinished, n > 0, let r = records[n], r.assumed || r.stopped || gone(r), r.signature == Self.signature(s) { continue }
      out.append(["kind": "scan", "job": max(0, n), "name": s.jobName, "count": 1])
      listed.insert(n)
    }
    for i in items where i.fromScan && !listed.contains(i.jobNumber) {
      out.append(["kind": "scan", "job": i.jobNumber, "name": i.jobName, "count": 1])
      listed.insert(i.jobNumber)
    }
    let photos = Dictionary(grouping: items.filter { !$0.fromScan }, by: \.jobNumber)
    for n in photos.keys.sorted() {
      guard let list = photos[n], let first = list.first else { continue }
      out.append(["kind": "photo", "job": n, "name": first.jobName, "count": list.count])
    }
    return (try? JSONSerialization.data(withJSONObject: out)).flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
  }
}

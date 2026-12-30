import ARKit
import RoomPlan
import SwiftUI
import UIKit

/// One finished part of a scan as it's written to the phone the moment it's done, so a call, a crash or an empty
/// battery can't take the rooms already walked.
struct SavedPart: Codable {
  var id: UUID
  var room: CapturedRoom
  var suggestedName: String?
  var photos: [RoomScan.Photo]
  /// It carried straight on from the part before (no "Next room"), and the app was left while it was being scanned.
  var continues: Bool
  var interrupted: Bool
  /// The whole-house visit it belongs to; nil for a single room.
  var setId: String?
  var startedAt: Date
  var level: String? = nil
  var partOf: UUID? = nil
}

/// The folder a running scan writes to: Documents/scans/<job>/unfinished/<start time>/, with a file per finished part
/// and the photos. It's cleared once the rooms are saved on the job, or when Hunter throws the scan away.
final class ScanKeeper {
  let folder: URL
  var photoFolder: URL { folder.appendingPathComponent("photos", isDirectory: true) }

  init(in parent: URL?) {
    let name = "\(Int(Date().timeIntervalSince1970))-\(UUID().uuidString.prefix(8))"
    let files = FileManager.default
    let wanted = (parent ?? files.temporaryDirectory).appendingPathComponent(name, isDirectory: true)
    folder = wanted
    try? files.createDirectory(at: wanted.appendingPathComponent("photos", isDirectory: true), withIntermediateDirectories: true)
  }

  func save(_ part: SavedPart, number: Int) throws {
    try FileManager.default.createDirectory(at: photoFolder, withIntermediateDirectories: true)
    try JSONEncoder().encode(part).write(to: folder.appendingPathComponent(String(format: "part-%03d.json", number)), options: .atomic)
  }

  /// The photos of the part being scanned now (it isn't finished, but its photos are already taken).
  func saveOpenPhotos(_ photos: [RoomScan.Photo]) {
    guard let d = try? JSONEncoder().encode(photos) else { return }
    try? d.write(to: folder.appendingPathComponent("open-photos.json"), options: .atomic)
  }

  func clear() { try? FileManager.default.removeItem(at: folder) }

  /// Free space on the phone, in MB (nil when iOS doesn't say).
  static func freeMB() -> Int? {
    let home = URL(fileURLWithPath: NSHomeDirectory())
    guard let v = try? home.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]), let bytes = v.volumeAvailableCapacityForImportantUsage else { return nil }
    return Int(bytes / 1_000_000)
  }
}

/// A scan that never got to Finish: what's waiting in its folder.
struct Leftover: Identifiable {
  let folder: URL
  let parts: Int
  let photos: Int
  var id: String { folder.lastPathComponent }
  var startedAt: Date { Date(timeIntervalSince1970: TimeInterval(id.components(separatedBy: "-").first ?? "") ?? 0) }
  var text: String {
    var bits: [String] = []
    if parts > 0 { bits.append("\(parts) room\(parts == 1 ? "" : "s or parts")") }
    if photos > 0 { bits.append("\(photos) photo\(photos == 1 ? "" : "s")") }
    return "A scan from \(startedAt.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day().hour().minute())) wasn't finished. \(bits.joined(separator: " and ")) \(parts + photos == 1 ? "was" : "were") kept."
  }
}

// MARK: - Scans that weren't finished

extension ScanStore {
  func unfinishedFolder(_ n: Int) -> URL { modelFolder(n).appendingPathComponent("unfinished", isDirectory: true) }

  func leftovers(_ n: Int) -> [Leftover] {
    let files = FileManager.default
    let names = (try? files.contentsOfDirectory(atPath: unfinishedFolder(n).path)) ?? []
    return names.sorted().compactMap { name -> Leftover? in
      let dir = unfinishedFolder(n).appendingPathComponent(name, isDirectory: true)
      let inside = (try? files.contentsOfDirectory(atPath: dir.path)) ?? []
      let shots = (try? files.contentsOfDirectory(atPath: dir.appendingPathComponent("photos").path)) ?? []
      let parts = inside.filter { $0.hasPrefix("part-") }.count
      let photos = shots.filter { $0.hasSuffix(".jpg") }.count
      return parts + photos > 0 ? Leftover(folder: dir, parts: parts, photos: photos) : nil
    }
  }

  func throwAway(_ l: Leftover) { try? FileManager.default.removeItem(at: l.folder) }

  /// Puts what was kept of an unfinished scan on the job, as Finish would have.
  func recover(_ l: Leftover, into scan: JobScan) -> (scan: JobScan, note: String) {
    let files = FileManager.default
    let photoFolder = l.folder.appendingPathComponent("photos", isDirectory: true)
    var pieces: [CapturedPiece] = []
    var setId: String?, level: String?, partOf: UUID?
    var unread = 0
    let names = ((try? files.contentsOfDirectory(atPath: l.folder.path)) ?? []).filter { $0.hasPrefix("part-") }.sorted()
    let already = Set(scan.rooms.flatMap { $0.pieces ?? [] })
    for name in names {
      guard let d = try? Data(contentsOf: l.folder.appendingPathComponent(name)), let p = try? JSONDecoder().decode(SavedPart.self, from: d) else { unread += 1; continue }
      if already.contains(p.id.uuidString) { continue }
      setId = setId ?? p.setId
      level = level ?? p.level
      partOf = partOf ?? p.partOf
      pieces.append(CapturedPiece(id: p.id, room: p.room, notes: "", suggestedName: p.suggestedName, photos: p.photos, continues: p.continues, interrupted: p.interrupted))
    }
    // Photos of the part he was in the middle of go with the part before it.
    var loose: [RoomScan.Photo] = []
    if let d = try? Data(contentsOf: l.folder.appendingPathComponent("open-photos.json")), let open = try? JSONDecoder().decode([RoomScan.Photo].self, from: d) {
      let had = Set(pieces.flatMap { $0.photos.map(\.file) })
      loose = open.filter { !had.contains($0.file) && files.fileExists(atPath: photoFolder.appendingPathComponent($0.file).path) }
    }
    var s = scan
    if !pieces.isEmpty {
      pieces[pieces.count - 1].photos += loose
    } else if !loose.isEmpty {
      var room = RoomScan(name: freeName("Photos only", in: s), scannedAt: l.startedAt, ceilingHeightFt: 0, floorAreaSF: 0, perimeterLF: 0, wallAreaSF: 0, netWallAreaSF: 0, ceilingAreaSF: 0, walls: [], doors: [], windows: [], openings: [], objects: [], outline: [])
      room.photos = movePhotos(loose, from: photoFolder, job: s.jobNumber).kept
      room.doubts = ["This room wasn't measured; only its photos were kept"]
      s.rooms.append(room)
    }
    if pieces.isEmpty {
      s.refreshChecks()
      let ok = save(s)
      if ok && unread == 0 { throwAway(l) }
      if unread > 0 { return (s, "\(unread) part\(unread == 1 ? "" : "s") of that scan couldn't be read, so \(unread == 1 ? "it needs" : "they need") scanning again.") }
      return (s, ok ? (loose.isEmpty ? "✓ That scan is on the job." : "✓ Photos recovered.") : Self.fullPhone)
    }
    let had = Set(s.rooms.map(\.id))
    var added = add(CaptureResult(pieces: pieces, house: nil, setId: setId, keptIn: unread == 0 ? l.folder : nil, photoFolder: photoFolder, level: level), to: s)
    if let partOf, had.contains(partOf) {
      for i in added.scan.rooms.indices where !had.contains(added.scan.rooms[i].id) { added.scan.rooms[i].partOf = partOf }
      save(added.scan)
    }
    guard unread > 0 else { return added }
    return (added.scan, added.note + " \(unread) part\(unread == 1 ? "" : "s") couldn't be read: compare the rooms with the house and scan what's missing.")
  }
}

// MARK: - Putting a finished scan on the job

extension ScanStore {
  static let fullPhone = "Your phone is full, so this scan isn't saved yet. Free up some space, then tap Recover it. Don't close Keystone before that if you can help it."

  func freeName(_ name: String, in scan: JobScan) -> String {
    let taken = Set(scan.rooms.map(\.name))
    if !taken.contains(name) { return name }
    var i = 2
    while taken.contains("\(name) \(i)") { i += 1 }
    return "\(name) \(i)"
  }

  /// The photos taken during a scan move from its own folder to the job's photos folder.
  private func movePhotos(_ photos: [RoomScan.Photo], from: URL, job n: Int) -> (kept: [RoomScan.Photo]?, lost: Int) {
    let files = FileManager.default, to = photoFolder(n)
    try? files.createDirectory(at: to, withIntermediateDirectories: true)
    let kept = photos.filter { p in
      let there = to.appendingPathComponent(p.file)
      return files.fileExists(atPath: there.path) || (try? files.moveItem(at: from.appendingPathComponent(p.file), to: there)) != nil
    }
    return (kept.isEmpty ? nil : kept, photos.count - kept.count)
  }

  /// A finished scan goes on the job: each room measured with its photos and 3D model, the parts of a big room put
  /// back together (Spaces.merge), and for a whole house its captured rooms, map and model. `name` is the name he
  /// gave a single room; a whole house's rooms are named from what Apple thought they were.
  func add(_ result: CaptureResult, to scan: JobScan, name: String? = nil) -> (scan: JobScan, note: String) {
    var s = scan
    let n = s.jobNumber
    migrateHouse(&s)
    let dir = modelFolder(n)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var lost = 0
    var measured: [RoomScan] = []
    for piece in result.pieces {
      var room = Measure.room(piece.room, name: "")
      if !piece.notes.isEmpty { room.notes = piece.notes }
      room.pieces = [piece.id.uuidString]
      room.frame = result.setId
      room.level = result.level
      if piece.interrupted { room.doubts = ["Keystone was left while this room was being scanned"] }
      let photos = movePhotos(piece.photos, from: result.photoFolder, job: n)
      room.photos = photos.kept
      lost += photos.lost
      measured.append(room)
    }
    var number = 0
    for group in Spaces.groups(measured, result.pieces.map(\.continues)) {
      number += 1
      var room = Spaces.merge(group.map { measured[$0] })
      var types: [String] = []
      for i in group { if let t = result.pieces[i].suggestedName, !types.contains(t) { types.append(t) } }
      room.name = freeName(name ?? (types.isEmpty ? "Room \(number)" : types.joined(separator: " + ")), in: s)
      // One part is one 3D model. A room put back together from parts is in the whole-house model.
      if group.count == 1 {
        let file = "\(room.id.uuidString).usdz"
        if (try? result.pieces[group[0]].room.export(to: dir.appendingPathComponent(file))) != nil { room.model = file }
      }
      s.rooms.append(room)
    }
    if let id = result.setId { keepSet(id, result, in: &s) }
    s.refreshChecks()
    let saved = save(s)
    if saved, let folder = result.keptIn { try? FileManager.default.removeItem(at: folder) }

    guard saved else { return (s, Self.fullPhone) }
    let count = number
    var note = "✓ \(count) room\(count == 1 ? "" : "s") added\(result.house != nil ? ". Tap 3D view to check the house" : ""). Tap a room to rename it or add notes."
    if let names = s.roomsToCheck { note += " Check these before using the totals: \(names)." }
    if result.interrupted { note += " You left Keystone during the scan, so make sure the rooms line up in the 3D view." }
    if lost > 0 { note += " \(lost) photo\(lost == 1 ? "" : "s") couldn't be saved (the phone may be full)." }
    return (s, note)
  }
}

// MARK: - Whole-house visits

extension ScanStore {
  /// A captured part with the id its measured room knows it by.
  struct HousePiece: Codable { var id: String; var room: CapturedRoom }

  private func setFolder(_ n: Int, _ id: String) -> URL { modelFolder(n).appendingPathComponent("houses", isDirectory: true).appendingPathComponent(id, isDirectory: true) }
  private func piecesFile(_ n: Int, _ id: String) -> URL { setFolder(n, id).appendingPathComponent("rooms.json") }
  private func mapFile(_ n: Int, _ id: String) -> URL { setFolder(n, id).appendingPathComponent("place.worldmap") }
  // Before each visit was kept on its own there was one of each per job, straight in the job's folder.
  private func oldRoomsFile(_ n: Int) -> URL { modelFolder(n).appendingPathComponent("house-rooms.json") }
  private func oldMapFile(_ n: Int) -> URL { modelFolder(n).appendingPathComponent("house.worldmap") }

  private func readPieces(_ n: Int, _ id: String) -> [HousePiece]? {
    guard let d = try? Data(contentsOf: piecesFile(n, id)) else { return nil }
    return try? JSONDecoder().decode([HousePiece].self, from: d)
  }
  private func writePieces(_ pieces: [HousePiece], _ n: Int, _ id: String) -> Bool {
    guard let d = try? JSONEncoder().encode(pieces) else { return false }
    try? FileManager.default.createDirectory(at: setFolder(n, id), withIntermediateDirectories: true)
    return (try? d.write(to: piecesFile(n, id), options: .atomic)) != nil
  }

  /// A job's one house from an older Keystone becomes its first visit. Its rooms are matched by their floor outline.
  func migrateHouse(_ s: inout JobScan) {
    let n = s.jobNumber, files = FileManager.default
    let has = files.fileExists(atPath: oldRoomsFile(n).path)
    guard s.houses == nil, has || s.houseModel != nil else { return }
    var visit = HouseSet(id: UUID().uuidString, startedAt: s.rooms.map(\.scannedAt).min() ?? Date())
    visit.model = s.houseModel
    if let d = try? Data(contentsOf: oldRoomsFile(n)), let rooms = try? JSONDecoder().decode([CapturedRoom].self, from: d) {
      let pieces = rooms.map { HousePiece(id: UUID().uuidString, room: $0) }
      if writePieces(pieces, n, visit.id) {
        visit.pieces = pieces.map(\.id)
        for p in pieces {
          let again = Measure.room(p.room, name: ""), outline = again.outline
          if let i = s.rooms.firstIndex(where: { $0.pieces == nil && !outline.isEmpty && ($0.scanned?.outline ?? $0.outline) == outline }) {
            s.rooms[i].pieces = [p.id]
            s.rooms[i].frame = visit.id
            // Without its level an upstairs room would look like it overlaps the one under it.
            s.rooms[i].floorFt = again.floorFt
          }
        }
        try? files.moveItem(at: oldMapFile(n), to: mapFile(n, visit.id))
        try? files.removeItem(at: oldRoomsFile(n))
      }
    }
    s.houses = [visit]
  }

  /// Files a whole-house scan under its visit: a new one, or the visit he carried on with.
  private func keepSet(_ id: String, _ result: CaptureResult, in s: inout JobScan) {
    let n = s.jobNumber, files = FileManager.default
    var houses = s.houses ?? []
    if !houses.contains(where: { $0.id == id }) { houses.append(HouseSet(id: id, startedAt: Date(), level: result.level)) }
    guard let i = houses.firstIndex(where: { $0.id == id }) else { return }
    let new = result.pieces.map { HousePiece(id: $0.id.uuidString, room: $0.room) }
    var pieces = readPieces(n, id) ?? []
    pieces.removeAll { p in new.contains { $0.id == p.id } }
    pieces += new
    if writePieces(pieces, n, id) { houses[i].pieces = pieces.map(\.id) }
    // No new map this time: an earlier one of this visit still fits, the positions are the same.
    if let map = result.worldMap { try? map.write(to: mapFile(n, id), options: .atomic) }
    // The model is of every room so far. If it wasn't built this time the old one stays until rebuildHouses has made
    // a new one: a model missing the newest rooms is better than none.
    let old = houses[i].model
    houses[i].stale = old == nil ? nil : true
    if let house = result.house {
      let file = "house-\(Int(Date().timeIntervalSince1970)).usdz"
      if (try? house.export(to: modelFolder(n).appendingPathComponent(file))) != nil {
        houses[i].model = file
        houses[i].stale = nil
        if let old, old != file { try? files.removeItem(at: modelFolder(n).appendingPathComponent(old)) }
      }
    }
    s.houses = houses
    s.houseModel = houses.last(where: { $0.model != nil })?.model
  }

  /// Whether a level (nil: an older scan's house, from before levels) can be carried on with.
  func canResumeHouse(_ n: Int, _ level: String?) -> Bool {
    let files = FileManager.default
    if level == nil, files.fileExists(atPath: oldRoomsFile(n).path) && files.fileExists(atPath: oldMapFile(n).path) { return true }
    return (scans[n]?.houses ?? []).contains { $0.level == level && !$0.pieces.isEmpty && files.fileExists(atPath: mapFile(n, $0.id).path) }
  }

  /// The newest visit to that level that has a map, to carry on with. nil when it can't be opened.
  func houseResume(_ n: Int, _ level: String?) -> HouseResume? {
    guard var s = scans[n] else { return nil }
    if s.houses == nil { migrateHouse(&s); save(s) }
    for visit in (s.houses ?? []).reversed() {
      if visit.level != level || visit.pieces.isEmpty { continue } // every room of that visit was removed
      guard let m = try? Data(contentsOf: mapFile(n, visit.id)) else { continue }
      guard let pieces = readPieces(n, visit.id), !pieces.isEmpty, let map = try? NSKeyedUnarchiver.unarchivedObject(ofClass: ARWorldMap.self, from: m) else { return nil }
      return HouseResume(setId: visit.id, rooms: pieces.map(\.room), worldMap: map)
    }
    return nil
  }

  func forgetHouse(_ n: Int) {
    let files = FileManager.default
    try? files.removeItem(at: modelFolder(n).appendingPathComponent("houses", isDirectory: true))
    try? files.removeItem(at: oldRoomsFile(n))
    try? files.removeItem(at: oldMapFile(n))
  }

  /// Every whole-house 3D model of the job, newest first, with the words to tell them apart in a file name and title.
  func houseModels(_ s: JobScan) -> [(url: URL, file: String, title: String, level: String?)] {
    let names: [String] = s.houses.map { $0.compactMap(\.model) } ?? [s.houseModel].compactMap { $0 }
    let old: [String] = (s.houses ?? []).filter { $0.stale == true }.compactMap(\.model)
    let urls = names.map { modelFolder(s.jobNumber).appendingPathComponent($0) }.filter { FileManager.default.fileExists(atPath: $0.path) }
    var out: [(url: URL, file: String, title: String, level: String?)] = []
    for u in urls.reversed() {
      // Each level has its own; a second visit to a level (or, before levels, to the house) is "earlier".
      let level = s.houses?.first { $0.model == u.lastPathComponent }?.level
      let i = out.filter { $0.level == level }.count, what = level ?? "Whole house"
      let title = i > 0 ? "\(what), earlier visit \(i)" : urls.reversed().filter { v in s.houses?.first { $0.model == v.lastPathComponent }?.level == level }.count > 1 ? "\(what), latest visit" : what
      let slug = level.map { $0.replacingOccurrences(of: "[^A-Za-z0-9]+", with: "-", options: .regularExpression).lowercased() }.map { "level-\($0)" } ?? "whole-house"
      let missing = old.contains(u.lastPathComponent) ? " (without the newest rooms)" : ""
      let stem = i == 0 ? slug : "\(slug)-earlier-\(i)"
      var name = stem, k = 2
      while out.contains(where: { $0.file == name }) { name = "\(stem)-\(k)"; k += 1 }
      out.append((url: u, file: name, title: title + missing, level: level))
    }
    return out
  }

  /// Takes a room off the job, and out of its house: the house's model still shows it, so it goes too until
  /// rebuildHouses has made a new one.
  func removeRoom(_ id: UUID, from scan: JobScan) -> JobScan {
    var s = scan
    migrateHouse(&s)
    guard let room = s.rooms.first(where: { $0.id == id }) else { return s }
    let gone = Set(room.pieces ?? [])
    let n = s.jobNumber
    s.rooms.removeAll { $0.id == id }
    for i in s.rooms.indices where s.rooms[i].partOf == id { s.rooms[i].partOf = nil } // its closets are rooms of their own again
    for (i, visit) in (s.houses ?? []).enumerated() where visit.pieces.contains(where: { gone.contains($0) }) {
      if let left = readPieces(n, visit.id)?.filter({ !gone.contains($0.id) }) { _ = writePieces(left, n, visit.id) }
      s.houses?[i].pieces.removeAll { gone.contains($0) }
      if let m = visit.model { try? FileManager.default.removeItem(at: modelFolder(n).appendingPathComponent(m)) }
      s.houses?[i].model = nil
    }
    if s.houses != nil { s.houseModel = s.houses?.last(where: { $0.model != nil })?.model }
    s.refreshChecks()
    save(s)
    return s
  }

  /// Builds the 3D model of any visit that has rooms but no model, or one missing its newest rooms (a room was removed,
  /// the scan was recovered, or the house couldn't be put together at Finish).
  /// Hands back the job's scan as it is by then, or nil when nothing changed.
  @MainActor
  func rebuildHouses(_ n: Int) async -> JobScan? {
    var changed = false
    for visit in scans[n]?.houses ?? [] where (visit.model == nil || visit.stale == true) && !visit.pieces.isEmpty {
      guard let pieces = readPieces(n, visit.id), !pieces.isEmpty,
            let house = try? await StructureBuilder(options: [.beautifyObjects]).capturedStructure(from: pieces.map(\.room)) else { continue }
      // Only if the house is still as it was when this started.
      guard var now = scans[n], let i = now.houses?.firstIndex(where: { $0.id == visit.id }), now.houses?[i].pieces == visit.pieces, now.houses?[i].model == visit.model else { continue }
      let file = "house-\(Int(Date().timeIntervalSince1970))-\(visit.id.prefix(4)).usdz"
      guard (try? house.export(to: modelFolder(n).appendingPathComponent(file))) != nil else { continue }
      now.houses?[i].model = file
      now.houses?[i].stale = nil
      now.houseModel = now.houses?.last(where: { $0.model != nil })?.model
      let saved = save(now)
      if saved, let old = visit.model { try? FileManager.default.removeItem(at: modelFolder(n).appendingPathComponent(old)) }
      changed = true
    }
    return changed ? scans[n] : nil
  }

  /// Moves everything in one folder into another, folder by folder. (Moving a folder whole fails when the other job
  /// has one of the same name, and what was in it would be lost.)
  func mergeFolder(_ from: URL, into to: URL) {
    let files = FileManager.default
    try? files.createDirectory(at: to, withIntermediateDirectories: true)
    for name in (try? files.contentsOfDirectory(atPath: from.path)) ?? [] {
      let a = from.appendingPathComponent(name), b = to.appendingPathComponent(name)
      var folder: ObjCBool = false
      if files.fileExists(atPath: a.path, isDirectory: &folder), folder.boolValue, files.fileExists(atPath: b.path) {
        mergeFolder(a, into: b)
      } else {
        try? files.moveItem(at: a, to: b)
      }
    }
  }
}

// MARK: - On screen

/// "A scan wasn't finished": on the job's rooms screen while there's one waiting.
struct LeftoverCard: View {
  let leftover: Leftover
  let recover: () -> Void
  let throwAway: () -> Void
  @State private var asking = false

  var body: some View {
    KCard {
      Text(leftover.text).font(.system(size: 17)).foregroundStyle(K.ink)
      KButton(title: "Recover it", icon: "arrow.uturn.backward", kind: .primary) { recover() }
      KButton(title: "Throw it away", icon: "trash", kind: .danger) { asking = true }
    }
    .confirmationDialog("Throw this scan away? It can't be brought back.", isPresented: $asking, titleVisibility: .visible) {
      Button("Throw it away", role: .destructive) { throwAway() }
    }
  }
}

/// A room's warnings (check this size, sloped ceiling) with what he can do about each.
struct RoomChecks: View {
  @Binding var room: RoomScan
  @State private var typing = false
  @State private var text = ""

  private var sizeLines: [String] { (room.check ?? []).filter { !$0.hasPrefix("Sloped") } }

  var body: some View {
    if let n = room.parts, n > 1 { Text(room.partsLine(n)).font(.system(size: 15)).foregroundStyle(K.muted) }
    if !sizeLines.isEmpty {
      KCard {
        ForEach(sizeLines, id: \.self) { Text($0).font(.system(size: 17)).foregroundStyle(K.warn) }
        KButton(title: "I checked it, the size is right", icon: "checkmark", kind: .line) { room.checked = true }
      }
    }
    if room.hasSlope {
      KCard {
        Text(room.ceilingTyped == true ? "Sloped ceiling: \(Fmt.sf(room.ceilingAreaSF)), as you typed it." : "Sloped ceiling: \(Fmt.sf(room.ceilingAreaSF)) is the flat area. The real ceiling is bigger.")
          .font(.system(size: 17)).foregroundStyle(room.ceilingTyped == true ? K.ink : K.warn)
        KButton(title: "Type the real ceiling size", icon: "pencil", kind: .line) { text = room.ceilingTyped == true ? Fmt.decimal(room.ceilingAreaSF) : ""; typing = true }
      }
      .alert("Ceiling (square feet)", isPresented: $typing) {
        TextField("\(Int(room.ceilingAreaSF.rounded()))", text: $text).keyboardType(.decimalPad)
        Button("Save") { if let v = Double(text.replacingOccurrences(of: ",", with: ".")), v > 0, v < 20000 { room.setCeilingArea(v) } }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text("Add up the sloped sides and any flat part. Drywall and paint use this number.")
      }
    }
  }
}

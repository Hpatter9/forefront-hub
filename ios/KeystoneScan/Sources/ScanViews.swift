import QuickLook
import RoomPlan
import SwiftUI
import UIKit

/// Each job's scanned rooms, kept on the phone (Documents/scans/<job>.json, 3D models in Documents/scans/<job>/)
/// until they're sent, so a lost signal or a closed app doesn't lose a scan.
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

  func scan(for job: Job) -> JobScan {
    if let s = scans[job.jobNumber] { return s }
    if let d = try? Data(contentsOf: file(job.jobNumber)) {
      let dec = JSONDecoder(); dec.dateDecodingStrategy = .iso8601
      if let s = try? dec.decode(JobScan.self, from: d) { scans[job.jobNumber] = s; return s }
    }
    return JobScan(jobNumber: job.jobNumber, jobName: job.name, address: job.address, rooms: [])
  }

  func save(_ s: JobScan) {
    scans[s.jobNumber] = s
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let e = JSONEncoder(); e.outputFormatting = [.prettyPrinted, .sortedKeys]; e.dateEncodingStrategy = .iso8601
    try? e.encode(s).write(to: file(s.jobNumber), options: .atomic)
  }
}

/// Everything about measuring one job, as one screen stack that slides up over Keystone.
struct ScanFlow: View {
  let job: Job
  let close: (_ rooms: Int, _ sent: Bool) -> Void
  var body: some View {
    NavigationStack { JobScanView(job: job, close: close) }
  }
}

private let roomNames = ["Kitchen", "Living Room", "Dining Room", "Family Room", "Bedroom", "Primary Bedroom", "Bathroom", "Primary Bathroom", "Half Bath", "Hallway", "Laundry", "Closet", "Basement", "Office", "Entry", "Mudroom", "Garage", "Stairs"]

struct JobScanView: View {
  @EnvironmentObject var store: ScanStore
  @AppStorage("units") private var units = "ftin"
  let job: Job
  let close: (_ rooms: Int, _ sent: Bool) -> Void

  @State private var scan: JobScan?
  @State private var capturing = false
  @State private var captureMode = CaptureMode.room
  @State private var pending: CapturedPiece?
  @State private var preview: URL?
  @State private var naming = false
  @State private var roomName = ""
  @State private var sending = false
  @State private var sent = false
  @State private var status: String?
  @State private var confirmClear = false

  var body: some View {
    List {
      Section {
        VStack(alignment: .leading, spacing: 4) {
          Text(job.address.isEmpty ? "No address in Homebase" : job.address).font(.subheadline)
          if !job.stage.isEmpty { Text(job.stage).font(.caption).foregroundStyle(.secondary) }
        }
        Button { captureMode = .house; capturing = true } label: {
          Label("Scan the whole house", systemImage: "house.fill").font(.title3.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 50)
        }
        .buttonStyle(.borderedProminent)
        .disabled(!RoomCaptureSession.isSupported)
        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 4, trailing: 16))
        Button { captureMode = .room; capturing = true } label: {
          Label("Scan one room", systemImage: "camera.metering.matrix").font(.headline).frame(maxWidth: .infinity, minHeight: 40)
        }
        .buttonStyle(.bordered)
        .disabled(!RoomCaptureSession.isSupported)
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
      } footer: {
        Text(RoomCaptureSession.isSupported
          ? "Whole house: start in one room and tap Next room as you walk into each new one; Finish puts the house together. Walk slowly, keep the floor and the tops of the walls in view, and say what you see (damage, materials): it goes in that room's notes."
          : "This iPhone has no LiDAR scanner, so it can't measure rooms.")
      }

      if let scan, !scan.rooms.isEmpty {
        if let house = houseURL {
          Section {
            Button { preview = house } label: { Label("Whole house in 3D", systemImage: "cube.transparent").font(.headline).frame(maxWidth: .infinity, minHeight: 40) }
              .buttonStyle(.borderedProminent)
          }
        }
        Section("Rooms") {
          ForEach(scan.rooms) { r in
            NavigationLink(value: r.id) {
              VStack(alignment: .leading, spacing: 3) {
                HStack {
                  Text(r.name).font(.headline)
                  if store.modelURL(job.jobNumber, r) != nil { Image(systemName: "cube").foregroundStyle(.secondary).font(.caption) }
                  if let n = r.notes, !n.isEmpty { Image(systemName: "note.text").foregroundStyle(.secondary).font(.caption) }
                }
                Text("\(Fmt.sf(r.floorAreaSF)) floor · ceiling \(Fmt.len(r.ceilingHeightFt, units))").font(.subheadline)
                Text("Walls \(Fmt.sf(r.netWallAreaSF)) · base \(Fmt.lf(r.baseboardLF)) · \(r.doors.count) doors · \(r.windows.count) windows").font(.caption).foregroundStyle(.secondary)
              }
            }
          }
          .onDelete { idx in var s = scan; s.rooms.remove(atOffsets: idx); store.save(s); self.scan = s }
        }

        Section("Whole job") {
          Total("Rooms", "\(scan.rooms.count)")
          Total("Floor", Fmt.sf(scan.floorSF))
          Total("Walls (openings out)", Fmt.sf(scan.wallsNetSF))
          Total("Ceilings", Fmt.sf(scan.ceilingSF))
          Total("Drywall (walls + ceilings)", Fmt.sf(scan.drywallSF))
          Total("Baseboard", Fmt.lf(scan.baseboardLF))
          Total("Doors · windows", "\(scan.rooms.reduce(0) { $0 + $1.doors.count }) · \(scan.rooms.reduce(0) { $0 + $1.windows.count })")
        }

        Section {
          Button { Task { await send() } } label: {
            Label(sending ? "Sending…" : "Send to Homebase", systemImage: "paperplane.fill").font(.headline)
          }
          .disabled(sending)
        } footer: {
          Text("Sends the measurements and each room's 3D model to this job's Documents in Homebase (with a sketch page for the estimate). Keystone on the laptop puts them in the job.")
        }
      }
      if let status { Section { Text(status) } }
    }
    .navigationTitle(job.name.isEmpty ? "Job #\(job.jobNumber)" : job.name)
    .navigationBarTitleDisplayMode(.inline)
    .navigationDestination(for: UUID.self) { id in
      if let b = roomBinding(id) {
        RoomDetailView(jobNumber: job.jobNumber, room: b, model: store.modelURL(job.jobNumber, b.wrappedValue)) {
          guard var s = scan else { return }
          s.rooms.removeAll { $0.id == id }
          store.save(s); scan = s
        }
      } else {
        Text("This room was removed.").foregroundStyle(.secondary)
      }
    }
    .toolbar {
      ToolbarItem(placement: .cancellationAction) { Button("Done") { close(scan?.rooms.count ?? 0, sent) } }
      ToolbarItem(placement: .primaryAction) {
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
        } label: { Image(systemName: "ellipsis.circle") }
      }
    }
    .confirmationDialog("Remove every room scanned on this job?", isPresented: $confirmClear, titleVisibility: .visible) {
      Button("Remove all", role: .destructive) { guard var s = scan else { return }; s.rooms = []; store.save(s); scan = s }
    }
    .onAppear { if scan == nil { scan = store.scan(for: job) } }
    .quickLookPreview($preview)
    .fullScreenCover(isPresented: $capturing) {
      CaptureScreen(mode: captureMode) { result in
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
      Form {
        TextField("Room name", text: $roomName)
        Section("Pick one") {
          ForEach(roomNames, id: \.self) { s in Button(s) { roomName = numbered(s) } }
        }
      }
      .navigationTitle("Which room was that?")
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Save") { keep() }.disabled(roomName.trimmingCharacters(in: .whitespaces).isEmpty) }
        ToolbarItem(placement: .cancellationAction) { Button("Throw away", role: .destructive) { pending = nil; naming = false } }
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

  private var houseURL: URL? {
    guard let m = scan?.houseModel else { return nil }
    let u = store.modelFolder(job.jobNumber).appendingPathComponent(m)
    return FileManager.default.fileExists(atPath: u.path) ? u : nil
  }

  /// A measured room with its notes and its 3D model (as Apple builds it: walls, doors, windows and fixtures).
  private func measured(_ piece: CapturedPiece, name: String) -> RoomScan {
    var room = Measure.room(piece.room, name: name)
    if !piece.notes.isEmpty { room.notes = piece.notes }
    let dir = store.modelFolder(job.jobNumber)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let file = "\(room.id.uuidString).usdz"
    if (try? piece.room.export(to: dir.appendingPathComponent(file))) != nil { room.model = file }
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
    if let house = result.house {
      let file = "house-\(Int(Date().timeIntervalSince1970)).usdz"
      if (try? house.export(to: store.modelFolder(job.jobNumber).appendingPathComponent(file))) != nil { s.houseModel = file }
    }
    store.save(s); scan = s
    status = "✓ \(result.pieces.count) room\(result.pieces.count == 1 ? "" : "s") added\(result.house != nil ? " and the whole house in 3D" : ""). Tap a room to rename it or check its notes."
  }

  private func send() async {
    guard let scan, let setup = SetupStore.load() else { status = "This iPhone isn't connected to Keystone. Connect it from Settings in Keystone."; return }
    let hb = HomebaseClient(setup: setup)
    sending = true; status = nil
    defer { sending = false }
    let stamp = { let f = DateFormatter(); f.dateFormat = "yyyyMMdd-HHmm"; return f.string(from: Date()) }()
    let base = "room-scan-\(job.jobNumber)-\(stamp)"
    do {
      let target = try await hb.resolve(job)
      let e = JSONEncoder(); e.outputFormatting = [.prettyPrinted, .sortedKeys]; e.dateEncodingStrategy = .iso8601
      try await hb.upload(job: target, fileName: "\(base).json", mime: "application/json", data: try e.encode(scan), title: "Room measurements (Keystone)")
      guard let png = FloorPlan.image(scan).pngData() else { throw NSError(domain: "Scan", code: 1, userInfo: [NSLocalizedDescriptionKey: "Couldn't draw the floor plan."]) }
      try await hb.upload(job: target, fileName: "\(base).png", mime: "image/png", data: png, title: "Floor plan (Keystone)")
      // The 3D models are extra: one that Homebase won't take doesn't stop the rest.
      var models = 0
      for r in scan.rooms {
        guard let u = store.modelURL(job.jobNumber, r), let d = try? Data(contentsOf: u) else { continue }
        let safe = r.name.replacingOccurrences(of: "[^A-Za-z0-9]+", with: "-", options: .regularExpression)
        if (try? await hb.upload(job: target, fileName: "\(base)-\(safe).usdz", mime: "model/vnd.usdz+zip", data: d, title: "\(r.name) in 3D (Keystone)")) != nil { models += 1 }
      }
      if let house = houseURL, let d = try? Data(contentsOf: house),
         (try? await hb.upload(job: target, fileName: "\(base)-whole-house.usdz", mime: "model/vnd.usdz+zip", data: d, title: "Whole house in 3D (Keystone)")) != nil { models += 1 }
      sent = true
      status = "✓ Sent \(scan.rooms.count) room\(scan.rooms.count == 1 ? "" : "s")\(models > 0 ? " and \(models) 3D model\(models == 1 ? "" : "s")" : "") to \(job.name) in Homebase."
    } catch {
      status = "Not sent: \(error.localizedDescription) The scans are kept on the phone; try again when you have signal."
    }
  }
}

private struct Total: View {
  let label: String, value: String
  init(_ label: String, _ value: String) { self.label = label; self.value = value }
  var body: some View {
    HStack { Text(label); Spacer(); Text(value).monospacedDigit().foregroundStyle(.secondary) }
  }
}

/// One room in full: its sizes, every wall, the doors, windows and openings with which wall they're in, the fixtures
/// the scanner recognised, notes, and the 3D model and floor plan.
struct RoomDetailView: View {
  @AppStorage("units") private var units = "ftin"
  @Environment(\.dismiss) private var dismiss
  let jobNumber: Int
  @Binding var room: RoomScan
  let model: URL?
  let delete: () -> Void

  @State private var preview: URL?
  @State private var editingHeight = false
  @State private var heightText = ""
  @State private var confirmDelete = false

  var body: some View {
    List {
      Section {
        TextField("Room name", text: $room.name).font(.title3.weight(.semibold))
        if let model {
          Button { preview = model } label: { Label("3D view", systemImage: "cube.transparent").frame(maxWidth: .infinity, minHeight: 34) }.buttonStyle(.borderedProminent)
        }
      } footer: {
        if model != nil { Text("3D view: drag to turn it, pinch to zoom, or tap AR to stand it in the real room.") }
      }

      Section("Size") {
        Row("Floor", Fmt.sf(room.floorAreaSF))
        Row("Ceiling", Fmt.sf(room.ceilingAreaSF))
        Button { heightText = String(format: "%.1f", room.ceilingHeightFt); editingHeight = true } label: {
          HStack {
            Text("Ceiling height").foregroundStyle(.primary)
            Spacer()
            Text(Fmt.len(room.ceilingHeightFt, units)).monospacedDigit().foregroundStyle(.secondary)
            Image(systemName: "pencil").font(.caption).foregroundStyle(.tint)
          }
        }
        if let m = room.measuredCeilingFt { Row("Scanner measured", Fmt.len(m, units)) }
        Row("Perimeter", Fmt.lf(room.perimeterLF))
        Row("Baseboard (doorways out)", Fmt.lf(room.baseboardLF))
        Row("Walls, gross", Fmt.sf(room.wallAreaSF))
        Row("Doors, windows, openings", Fmt.sf(room.openingsSF))
        Row("Walls, net", Fmt.sf(room.netWallAreaSF))
        Row("Drywall / paint (walls + ceiling)", Fmt.sf(room.drywallSF))
        Row("Volume", "\(Int(room.volumeCF).formatted()) CF")
      }

      Section("Walls (\(room.walls.count))") {
        ForEach(Array(room.walls.enumerated()), id: \.offset) { i, w in
          Row("Wall \(i + 1)", "\(Fmt.len(w.lengthFt, units)) × \(Fmt.len(w.heightFt, units)) · \(Fmt.sf(w.lengthFt * w.heightFt))")
        }
      }

      let ow = room.doors + room.windows + room.openings
      if !ow.isEmpty {
        Section("Doors, windows and openings (\(ow.count))") {
          ForEach(Array(ow.enumerated()), id: \.offset) { _, o in
            Row(o.kind.capitalized + (room.wallNumber(of: o).map { " · wall \($0)" } ?? ""), "\(Fmt.len(o.widthFt, units)) × \(Fmt.len(o.heightFt, units))")
          }
        }
      }

      if !room.objects.isEmpty {
        Section("Fixtures the scanner saw (\(room.objects.count))") {
          ForEach(Array(room.objects.enumerated()), id: \.offset) { _, o in
            Row(o.kind.capitalized, "\(Fmt.len(o.widthFt, units)) × \(Fmt.len(o.depthFt, units)) · \(Fmt.len(o.heightFt, units)) tall")
          }
        }
      }

      Section("Notes") {
        TextField("Damage, materials, what to replace…", text: Binding(get: { room.notes ?? "" }, set: { room.notes = $0.isEmpty ? nil : $0 }), axis: .vertical)
          .lineLimit(3...10)
      }

      Section {
        Button("Remove this room", role: .destructive) { confirmDelete = true }
      }
    }
    .navigationTitle(room.name)
    .navigationBarTitleDisplayMode(.inline)
    .quickLookPreview($preview)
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

private struct Row: View {
  let label: String, value: String
  init(_ label: String, _ value: String) { self.label = label; self.value = value }
  var body: some View {
    HStack(alignment: .firstTextBaseline) {
      Text(label)
      Spacer(minLength: 12)
      Text(value).monospacedDigit().foregroundStyle(.secondary).multilineTextAlignment(.trailing)
    }
  }
}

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
  @State private var pending: CapturedRoom?
  @State private var naming = false
  @State private var roomName = ""
  @State private var sending = false
  @State private var sent = false
  @State private var status: String?
  @State private var showPlan = false
  @State private var confirmClear = false

  var body: some View {
    List {
      Section {
        VStack(alignment: .leading, spacing: 4) {
          Text(job.address.isEmpty ? "No address in Homebase" : job.address).font(.subheadline)
          if !job.stage.isEmpty { Text(job.stage).font(.caption).foregroundStyle(.secondary) }
        }
        Button { capturing = true } label: {
          Label("Scan a room", systemImage: "camera.metering.matrix").font(.title3.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 50)
        }
        .buttonStyle(.borderedProminent)
        .disabled(!RoomCaptureSession.isSupported)
        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
      } footer: {
        Text(RoomCaptureSession.isSupported
          ? "Stand in the doorway, aim at the walls and walk slowly around the room. Keep the floor and the tops of the walls in view. Open closet doors you want measured."
          : "This iPhone has no LiDAR scanner, so it can't measure rooms.")
      }

      if let scan, !scan.rooms.isEmpty {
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
          Button { showPlan = true } label: { Label("Floor plan", systemImage: "square.split.2x2") }
          Button { Task { await send() } } label: {
            Label(sending ? "Sending…" : "Send to Homebase", systemImage: "paperplane.fill").font(.headline)
          }
          .disabled(sending)
        } footer: {
          Text("Sends the measurements, the floor plan and each room's 3D model to this job's Documents in Homebase. Keystone on the laptop puts them in the job for the estimate.")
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
          Button { showPlan = true } label: { Label("Floor plan", systemImage: "square.split.2x2") }.disabled(scan?.rooms.isEmpty ?? true)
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
    .fullScreenCover(isPresented: $capturing) {
      CaptureScreen { room in
        capturing = false
        if let room { pending = room; roomName = ""; naming = true }
      }
      .ignoresSafeArea()
    }
    .sheet(isPresented: $naming) { nameSheet }
    .sheet(isPresented: $showPlan) {
      if let scan { PlanSheet(scan: scan) }
    }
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

  private func keep() {
    guard let captured = pending else { return }
    var s = scan ?? store.scan(for: job)
    var room = Measure.room(captured, name: roomName.trimmingCharacters(in: .whitespaces))
    // The 3D model, as Apple builds it: walls, doors, windows and fixtures, to look around or place in AR.
    let dir = store.modelFolder(job.jobNumber)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let name = "\(room.id.uuidString).usdz"
    if (try? captured.export(to: dir.appendingPathComponent(name))) != nil { room.model = name }
    s.rooms.append(room)
    store.save(s); scan = s
    pending = nil; naming = false; status = nil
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
  @State private var showPlan = false
  @State private var editingHeight = false
  @State private var heightText = ""
  @State private var confirmDelete = false

  var body: some View {
    List {
      Section {
        TextField("Room name", text: $room.name).font(.title3.weight(.semibold))
        HStack(spacing: 10) {
          if let model {
            Button { preview = model } label: { Label("3D view", systemImage: "cube.transparent") }.buttonStyle(.borderedProminent)
          }
          Button { showPlan = true } label: { Label("Floor plan", systemImage: "square.split.2x2") }.buttonStyle(.bordered)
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
    .sheet(isPresented: $showPlan) {
      PlanSheet(scan: JobScan(jobNumber: jobNumber, jobName: room.name, address: "", rooms: [room]))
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

/// The floor plan, big enough to read, with pinch to zoom, and a way to save or send it.
struct PlanSheet: View {
  let scan: JobScan
  @Environment(\.dismiss) private var dismiss
  @State private var zoom: CGFloat = 1
  @GestureState private var pinch: CGFloat = 1

  var body: some View {
    let image = FloorPlan.image(scan)
    NavigationStack {
      ScrollView([.horizontal, .vertical]) {
        Image(uiImage: image).resizable().scaledToFit()
          .frame(width: max(340, UIScreen.main.bounds.width - 20) * zoom * pinch)
          .gesture(MagnificationGesture().updating($pinch) { v, s, _ in s = v }.onEnded { zoom = min(4, max(1, zoom * $0)) })
      }
      .background(Color.white)
      .navigationTitle("Floor plan")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
        ToolbarItem(placement: .primaryAction) {
          ShareLink(item: Image(uiImage: image), preview: SharePreview("Floor plan", image: Image(uiImage: image))) { Image(systemName: "square.and.arrow.up") }
        }
      }
    }
  }
}

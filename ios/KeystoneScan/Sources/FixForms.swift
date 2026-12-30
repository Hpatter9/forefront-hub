import SwiftUI

/// Putting sizes right by hand, without scanning the room again (the arithmetic is in Fixes.swift): one wall, one
/// door, window or opening, and the cabinets the app worked out.

/// Which wall or opening is being changed. A hole without an index is a new one.
enum SizeEdit: Identifiable {
  case wall(Int), hole(Int?), cabinets
  var id: String {
    switch self {
    case .wall(let i): return "wall\(i)"
    case .hole(let i): return "hole\(i ?? -1)"
    case .cabinets: return "cabinets"
    }
  }
}

/// A line of figures he can change: the same as KStat, with a pencil.
struct KEdit: View {
  let label: String, value: String
  let action: () -> Void
  init(_ label: String, _ value: String, action: @escaping () -> Void) { self.label = label; self.value = value; self.action = action }
  var body: some View {
    Button(action: action) {
      HStack(alignment: .firstTextBaseline) {
        Text(label).font(.system(size: 17)).foregroundStyle(K.muted)
        Spacer(minLength: 12)
        Text(value).font(.system(size: 17, weight: .medium)).monospacedDigit().foregroundStyle(K.ink).multilineTextAlignment(.trailing)
        Image(systemName: "pencil").font(.system(size: 15)).foregroundStyle(K.accent)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

struct SizeForm: View {
  @Binding var room: RoomScan
  let edit: SizeEdit

  var body: some View {
    switch edit {
    case .wall(let i): WallForm(room: $room, index: i)
    case .hole(let i): HoleForm(room: $room, index: i)
    case .cabinets: CabinetForm(room: $room)
    }
  }
}

private struct WallForm: View {
  @Environment(\.dismiss) private var dismiss
  @AppStorage("units") private var units = "ftin"
  @Binding var room: RoomScan
  let index: Int
  @State private var length = ""
  @State private var height = ""
  @State private var problem: String?

  var body: some View {
    KScreen(title: "Wall \(index + 1)", subtitle: "Type 12' 6\" or 12.5", leadingIcon: "xmark", leading: { dismiss() }) {
      KField(label: "Length", placeholder: "12.5", text: $length)
      KField(label: "Height of this wall", placeholder: "8", text: $height)
      if let problem { Text(problem).font(.system(size: 17)).foregroundStyle(K.warn) }
      KButton(title: "Save", icon: "checkmark", kind: .primary) { save() }
      Text("A new length stretches the room: the wall across from it, the floor and the baseboard follow. The height changes this wall only; use Ceiling height for all of them.")
        .font(.system(size: 15)).foregroundStyle(K.muted)
    }
    .onAppear {
      guard room.walls.indices.contains(index) else { return }
      length = Fmt.decimal(room.walls[index].lengthFt); height = Fmt.decimal(room.walls[index].heightFt)
    }
  }

  private func save() {
    guard room.walls.indices.contains(index) else { return dismiss() }
    let w = room.walls[index]
    guard let l = Measure.parseFeet(length), l > 0.2, l < 200, let h = Measure.parseFeet(height), h > 0.2, h < 40 else { problem = "Type a length and a height in feet, like 12' 6\" or 12.5."; return }
    var r = room
    if abs(l - w.lengthFt) > 0.004 { r.fix("Wall \(index + 1) length \(Fmt.len(w.lengthFt, units)) to \(Fmt.len(l, units))") { Fixes.wallLength($0, index, l) } }
    if abs(h - w.heightFt) > 0.004 { r.fix("Wall \(index + 1) height \(Fmt.len(w.heightFt, units)) to \(Fmt.len(h, units))") { Fixes.wallHeight($0, index, h) } }
    room = r
    dismiss()
  }
}

private struct HoleForm: View {
  @Environment(\.dismiss) private var dismiss
  @AppStorage("units") private var units = "ftin"
  @Binding var room: RoomScan
  let index: Int?
  @State private var kind = "door"
  @State private var wall = 0
  @State private var width = ""
  @State private var height = ""
  @State private var problem: String?

  var body: some View {
    KScreen(title: index == nil ? "Add a door or window" : kind.capitalized, subtitle: "Type 2' 8\" or 2.67", leadingIcon: "xmark", leading: { dismiss() }) {
      Picker("What is it", selection: $kind) {
        Text("Door").tag("door"); Text("Window").tag("window"); Text("Opening").tag("opening")
      }
      .pickerStyle(.segmented)
      if index == nil {
        HStack {
          Text("In which wall").font(.system(size: 17)).foregroundStyle(K.muted)
          Spacer()
          Picker("In which wall", selection: $wall) {
            ForEach(Array(room.walls.enumerated()), id: \.offset) { i, w in Text("Wall \(i + 1) · \(Fmt.len(w.lengthFt, units))").tag(i) }
          }
        }
      }
      KField(label: "Width", placeholder: "2' 8\"", text: $width)
      KField(label: "Height", placeholder: "6' 8\"", text: $height)
      if let problem { Text(problem).font(.system(size: 17)).foregroundStyle(K.warn) }
      KButton(title: "Save", icon: "checkmark", kind: .primary) { save() }
      if index != nil { KButton(title: "It isn't there, remove it", icon: "trash", kind: .danger) { remove() } }
    }
    .onAppear {
      guard let index, Fixes.holes(room).indices.contains(index) else { return }
      let o = Fixes.holes(room)[index]
      kind = o.kind; width = Fmt.decimal(o.widthFt); height = Fmt.decimal(o.heightFt)
    }
  }

  private func size(_ w: Double, _ h: Double) -> String { "\(Fmt.len(w, units)) × \(Fmt.len(h, units))" }

  private func save() {
    guard let w = Measure.parseFeet(width), w > 0.2, w < 60, let h = Measure.parseFeet(height), h > 0.2, h < 40 else { problem = "Type a width and a height in feet, like 2' 8\" or 2.67."; return }
    if let index {
      guard Fixes.holes(room).indices.contains(index) else { return dismiss() }
      let o = Fixes.holes(room)[index]
      if abs(o.widthFt - w) > 0.004 || abs(o.heightFt - h) > 0.004 || o.kind != kind {
        room.fix("\(o.kind.capitalized) \(size(o.widthFt, o.heightFt)) to \(kind) \(size(w, h))") { Fixes.hole($0, index, kind, w, h) }
      }
    } else if room.walls.indices.contains(wall) {
      room.fix("Added a \(kind) \(size(w, h)) in wall \(wall + 1)") { Fixes.addHole($0, wall, kind, w, h) }
    }
    dismiss()
  }

  private func remove() {
    if let index, Fixes.holes(room).indices.contains(index) {
      let o = Fixes.holes(room)[index]
      room.fix("Removed a \(o.kind) \(size(o.widthFt, o.heightFt))") { Fixes.dropHole($0, index) }
    }
    dismiss()
  }
}

/// The app works these out by itself; this is for when the scanner missed a cabinet.
private struct CabinetForm: View {
  @Environment(\.dismiss) private var dismiss
  @Binding var room: RoomScan
  @State private var base = ""
  @State private var upper = ""
  @State private var tall = ""
  @State private var counter = ""

  var body: some View {
    KScreen(title: "Cabinets", subtitle: "Worked out from the scan", leadingIcon: "xmark", leading: { dismiss() }) {
      KField(label: "Base cabinets (LF)", placeholder: "0", text: $base)
      KField(label: "Upper cabinets (LF)", placeholder: "0", text: $upper)
      KField(label: "Full-height cabinets (LF)", placeholder: "0", text: $tall)
      KField(label: "Countertop (SF)", placeholder: "0", text: $counter)
      KButton(title: "Save", icon: "checkmark", kind: .primary) {
        room.cabinets = .init(baseLF: num(base), upperLF: num(upper), tallLF: num(tall), counterSF: num(counter), typed: true)
        dismiss()
      }
      if room.cabinets?.typed == true {
        KButton(title: "Use the scanner's numbers", icon: "arrow.uturn.backward", kind: .line) { room.cabinets = nil; dismiss() }
      }
    }
    .onAppear {
      guard let c = room.cabinets else { return }
      base = Fmt.decimal(c.baseLF); upper = Fmt.decimal(c.upperLF); tall = Fmt.decimal(c.tallLF); counter = Fmt.decimal(c.counterSF)
    }
  }

  private func num(_ s: String) -> Double { max(0, Measure.parseFeet(s) ?? 0) }
}

/// Which level: Basement, Main level, Upper level, any other this job has, or one he types. Used on a room.
struct LevelPicker: View {
  let has: [String]
  @Binding var level: String?
  @State private var typing = false
  @State private var name = ""

  static func choices(_ has: [String]) -> [String] { Levels.usual + has.filter { !$0.isEmpty && !Levels.usual.contains($0) } }

  /// What he typed, or the level it already is when only the capitals differ.
  static func tidy(_ typed: String, _ has: [String]) -> String {
    let t = typed.trimmingCharacters(in: .whitespacesAndNewlines)
    return choices(has).first { $0.caseInsensitiveCompare(t) == .orderedSame } ?? t
  }

  var body: some View {
    Menu {
      ForEach(Self.choices(has), id: \.self) { l in Button(l) { level = l } }
      Button("Other…") { name = ""; typing = true }
      if level != nil { Button("No level") { level = nil } }
    } label: {
      HStack {
        Text("Level").font(.system(size: 17)).foregroundStyle(K.muted)
        Spacer()
        Text(level ?? "Pick one").font(.system(size: 17, weight: .medium)).foregroundStyle(level == nil ? K.accent : K.ink)
        Image(systemName: "chevron.up.chevron.down").font(.system(size: 14)).foregroundStyle(K.accent)
      }
      .contentShape(Rectangle())
    }
    .alert("What is the level called?", isPresented: $typing) {
      TextField("Third floor, garage…", text: $name)
      Button("Save") { let n = Self.tidy(name, has); if !n.isEmpty { level = n } }
      Button("Cancel", role: .cancel) {}
    }
  }
}

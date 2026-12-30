import Foundation
import RoomPlan
import simd

/// One scanned room, as the estimate needs it: feet and square feet, the walls with their lengths, the doors, windows
/// and openings in them, and the floor outline (for the sketch). Worked out on the phone from Apple's RoomPlan result.
struct RoomScan: Codable, Identifiable {
  struct Wall: Codable {
    var lengthFt: Double; var heightFt: Double; var start: [Double]; var end: [Double]
    /// A curved wall: its length is along the curve (start/end are its two ends); `radiusFt` is the curve's radius.
    var curved: Bool? = nil
    var radiusFt: Double? = nil
    /// The wall's own area when it isn't a plain rectangle (a sloped or vaulted top), from its corner outline.
    var areaSF: Double? = nil
    /// He typed this length: fixing the wall across from it doesn't change it.
    var typed: Bool? = nil
  }
  struct Opening: Codable { var kind: String; var widthFt: Double; var heightFt: Double; var center: [Double]; var along: [Double] }
  struct Thing: Codable {
    var kind: String; var widthFt: Double; var depthFt: Double; var heightFt: Double
    /// Where it sits seen from above (feet) and the way it faces, for the floor plan. Older scans don't have them.
    var center: [Double]? = nil
    var along: [Double]? = nil
    /// Stairs: about how many steps (the rise over a 7½" step).
    var steps: Int? = nil
    /// How high its bottom hangs off the floor: a base cabinet from an upper (Levels.cabinets).
    var bottomFt: Double? = nil
  }
  /// Cabinets and counters, worked out from the scanner's boxes (`typed`: he put a number right by hand).
  struct Cabinets: Codable, Equatable {
    var baseLF: Double
    var upperLF: Double
    var tallLF: Double
    var counterSF: Double
    var typed: Bool? = nil
  }
  /// The sizes as the scanner measured them, kept from the first one he changes, to go back to.
  struct Sizes: Codable {
    var walls: [Wall]
    var doors: [Opening]
    var windows: [Opening]
    var openings: [Opening]
    var objects: [Thing]
    var outline: [[Double]]
    var partOutlines: [[[Double]]]?
    var floorAreaSF: Double
    var ceilingAreaSF: Double
    var ceilingTyped: Bool?
    var ceilingHeightFt: Double
    var perimeterLF: Double
    var wallAreaSF: Double
    var netWallAreaSF: Double
  }
  /// What the scanner can't see, added by hand or measured with the camera: stairs, railings (with balusters), and
  /// anything else worth a length or a count.
  struct Extra: Codable, Identifiable {
    var id = UUID()
    var kind: String
    var lengthFt: Double? = nil
    var widthFt: Double? = nil
    var heightFt: Double? = nil
    var count: Int? = nil
    var note: String? = nil
  }
  /// A photo the scanner took while he walked the room (a still from the scanning camera), kept on the phone in
  /// Documents/scans/<job>/photos/ and sent to Homebase with the room (then on to CompanyCam by Keystone). Where the
  /// phone stood (x, z in feet, the scan's own frame) and which way it faced (degrees) are kept for pinning photos
  /// to the floor plan later.
  struct Photo: Codable, Identifiable {
    var id = UUID()
    var file: String
    var takenAt: Date
    var x: Double? = nil
    var z: Double? = nil
    var heading: Double? = nil
    /// Taken with the shutter button rather than automatically.
    var byHand: Bool? = nil
    /// He tapped the screen on something that matters: the photo has a red ring where he tapped (tapX, tapY as
    /// fractions of the photo), and markX / markZ are where that thing is in the room (feet, the scan's frame).
    var important: Bool? = nil
    var tapX: Double? = nil
    var tapY: Double? = nil
    var markX: Double? = nil
    var markZ: Double? = nil
    /// Already uploaded to Homebase (so a second Send doesn't add it again).
    var sent: Bool? = nil
  }

  var id = UUID()
  var name: String
  var scannedAt: Date
  var ceilingHeightFt: Double
  var floorAreaSF: Double
  var perimeterLF: Double
  /// All the walls' area, then the same with the doors, windows and openings taken out.
  var wallAreaSF: Double
  var netWallAreaSF: Double
  var ceilingAreaSF: Double
  var walls: [Wall]
  var doors: [Opening]
  var windows: [Opening]
  var openings: [Opening]
  /// Fixtures RoomPlan recognised (tub, toilet, vanity/sink, cabinets, appliances...): a check on the scope.
  var objects: [Thing]
  /// The floor's outline, in feet, seen from above (x across, y down the page).
  var outline: [[Double]]
  /// Hunter's notes on the room, and the ceiling height the scanner measured when he has typed a different one.
  var notes: String? = nil
  var measuredCeilingFt: Double? = nil
  /// The room's 3D model file on the phone (Documents/scans/<job>/<id>.usdz), when it was saved.
  var model: String? = nil
  /// Stairs, railings and the like added by hand (see Extra).
  var extras: [Extra]? = nil
  /// Photos taken during the scan (see Photo).
  var photos: [Photo]? = nil

  // Everything below is newer; older scans don't have it.
  /// A wall has a sloped or vaulted top, so the ceiling is bigger than the floor. `ceilingAreaSF` is the flat area until
  /// Hunter types the real one (`ceilingTyped`).
  var slopedCeiling: Bool? = nil
  var ceilingTyped: Bool? = nil
  /// How high this room's floor is in the scan's own frame (feet): tells upstairs from downstairs.
  var floorFt: Double? = nil
  /// The visit it was scanned on: rooms with the same one share positions, so they can be laid over each other.
  var frame: String? = nil
  /// The captured parts it was measured from (their ids in the visit's saved rooms).
  var pieces: [String]? = nil
  /// A big room the scanner split and put back together (Spaces.merge): how many parts, each part's floor outline
  /// (`outline` is then empty), and the floor that was seen twice and is counted once.
  var parts: Int? = nil
  var partOutlines: [[[Double]]]? = nil
  var overlapSF: Double? = nil
  /// What went wrong while scanning it, and `check`: every plain-words warning to read before using its numbers
  /// (kept up to date by JobScan.refreshChecks). `checked` = Hunter looked and the size is right.
  var doubts: [String]? = nil
  var check: [String]? = nil
  var checked: Bool? = nil
  /// The level of the house it's on ("Basement", "Main level", "Upper level" or his own name).
  var level: String? = nil
  /// The room this closet (or alcove) belongs to: it's measured on its own and counted with that room.
  var partOf: UUID? = nil
  var cabinets: Cabinets? = nil
  /// What he put right by hand, in words, and the sizes from before.
  var fixed: [String]? = nil
  var scanned: Sizes? = nil
}

extension RoomScan {
  /// Changes the sizes by hand (Fixes.swift), keeping what the scanner measured and a line saying what changed.
  mutating func fix(_ line: String, _ change: (RoomScan) -> RoomScan) {
    let before = scanned ?? Sizes(walls: walls, doors: doors, windows: windows, openings: openings, objects: objects, outline: outline, partOutlines: partOutlines,
                                  floorAreaSF: floorAreaSF, ceilingAreaSF: ceilingAreaSF, ceilingTyped: ceilingTyped, ceilingHeightFt: ceilingHeightFt,
                                  perimeterLF: perimeterLF, wallAreaSF: wallAreaSF, netWallAreaSF: netWallAreaSF)
    self = change(self)
    scanned = before
    fixed = (fixed ?? []) + [line]
  }

  /// Back to what the scanner measured.
  mutating func unfix() {
    fixed = nil
    guard let s = scanned else { return }
    walls = s.walls; doors = s.doors; windows = s.windows; openings = s.openings; objects = s.objects
    outline = s.outline; partOutlines = s.partOutlines
    floorAreaSF = s.floorAreaSF; ceilingAreaSF = s.ceilingAreaSF; ceilingTyped = s.ceilingTyped; ceilingHeightFt = s.ceilingHeightFt
    perimeterLF = s.perimeterLF; wallAreaSF = s.wallAreaSF; netWallAreaSF = s.netWallAreaSF
    scanned = nil
    // A height typed in an older Keystone was already in those sizes.
    if let m = measuredCeilingFt, abs(m - ceilingHeightFt) > 0.004 { self = Fixes.ceiling(self, m) }
    measuredCeilingFt = nil
  }

  private func r1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
  /// Door and opening widths: where there's no baseboard.
  var doorwaysLF: Double { (doors + openings).reduce(0) { $0 + $1.widthFt } }
  /// Baseboard / shoe: the floor's edge less the doorways.
  var baseboardLF: Double { r1(max(0, perimeterLF - doorwaysLF)) }
  /// Crown / ceiling edge: the whole way around.
  var crownLF: Double { perimeterLF }
  var openingsSF: Double { r1((doors + windows + openings).reduce(0) { $0 + $1.widthFt * $1.heightFt }) }
  /// Walls with the openings out, plus the ceiling: the drywall and paint area.
  var drywallSF: Double { r1(netWallAreaSF + ceilingAreaSF) }
  var hasSlope: Bool { slopedCeiling ?? walls.contains { $0.areaSF != nil } }
  /// Under a slope the height used is the sloped walls' average, not the peak.
  var volumeCF: Double {
    let sloped = walls.filter { $0.areaSF != nil && $0.lengthFt > 0 }
    let length = sloped.reduce(0.0) { $0 + $1.lengthFt }
    let area = sloped.reduce(0.0) { $0 + ($1.areaSF ?? 0) }
    let height = length > 0 ? area / length : ceilingHeightFt
    return (floorAreaSF * height).rounded()
  }

  /// Hunter knows better: every wall gets this height (under a slope each goes up or down as much, so the slope stays) and
  /// the wall areas are worked out again.
  mutating func setCeiling(_ ft: Double) {
    guard ft > 0 else { return }
    let was = ceilingHeightFt
    if slopedCeiling == nil && hasSlope { slopedCeiling = true }
    fix("Ceiling \(Measure.feetInches(was)) to \(Measure.feetInches(ft))") { Fixes.ceiling($0, ft) }
    if measuredCeilingFt == nil { measuredCeilingFt = was }
  }

  /// The real ceiling area of a sloped ceiling, typed by Hunter.
  mutating func setCeilingArea(_ sf: Double) {
    guard sf > 0 else { return }
    ceilingAreaSF = r1(sf)
    ceilingTyped = true
  }

  /// Which wall (1-based) an opening is in: the one its middle is closest to.
  func wallNumber(of o: Opening) -> Int? {
    guard o.center.count == 2 else { return nil }
    let p = SIMD2(o.center[0], o.center[1])
    var best: (Int, Double)?
    for (i, w) in walls.enumerated() where w.start.count == 2 && w.end.count == 2 {
      let a = SIMD2(w.start[0], w.start[1]), b = SIMD2(w.end[0], w.end[1]), ab = b - a
      let t = max(0, min(1, simd_dot(p - a, ab) / max(1e-9, simd_dot(ab, ab))))
      let d = simd_length(p - (a + ab * t))
      if best == nil || d < best!.1 { best = (i + 1, d) }
    }
    return best?.0
  }
}

extension JobScan {
  /// Works out every room's warnings again (after a room is added, changed or removed).
  mutating func refreshChecks() {
    let lines = Spaces.checks(rooms)
    for i in rooms.indices {
      rooms[i].check = lines[i].isEmpty ? nil : lines[i]
      if rooms[i].cabinets?.typed == true { continue }
      let c = Levels.cabinets(rooms[i])
      rooms[i].cabinets = c.count == 4 ? .init(baseLF: c[0], upperLF: c[1], tallLF: c[2], counterSF: c[3]) : nil
    }
  }
  /// The levels scanned, bottom up; [""] or a "" at the end is rooms without one.
  var levels: [String] { Levels.names(rooms) }
  /// Whether levels say anything on this job (older scans have none).
  var hasLevels: Bool { rooms.contains { $0.level != nil } }
  /// One level's rooms as a scan of their own, for its plan and totals.
  func on(_ level: String) -> JobScan {
    var s = self
    s.rooms = rooms.filter { ($0.level ?? "") == level }
    return s
  }
  /// The closets that belong to a room.
  func closets(of room: RoomScan) -> [RoomScan] { rooms.filter { $0.partOf == room.id && $0.id != room.id } }
  /// The room a closet belongs to, while it's still on the job.
  func parent(of room: RoomScan) -> RoomScan? { room.partOf.flatMap { id in rooms.first { $0.id == id && $0.id != room.id } } }
  /// The rooms in the order they're listed: each with its closets right after it.
  var listed: [RoomScan] {
    rooms.filter { parent(of: $0) == nil }.flatMap { [$0] + closets(of: $0) }
  }
  static func levelTitle(_ level: String) -> String { level.isEmpty ? "No level set" : level }
  /// "Living Room, Hallway" when some rooms' numbers need a look, else nil.
  var roomsToCheck: String? {
    let names = rooms.filter { !($0.check ?? []).isEmpty }.map(\.name)
    return names.isEmpty ? nil : names.joined(separator: ", ")
  }
  var floorSF: Double { rooms.reduce(0) { $0 + $1.floorAreaSF } }
  var wallsNetSF: Double { rooms.reduce(0) { $0 + $1.netWallAreaSF } }
  var ceilingSF: Double { rooms.reduce(0) { $0 + $1.ceilingAreaSF } }
  var baseboardLF: Double { rooms.reduce(0) { $0 + $1.baseboardLF } }
  var drywallSF: Double { rooms.reduce(0) { $0 + $1.drywallSF } }

  /// The measurements as plain text, to copy into a note, a text or an email.
  func summary(_ units: String) -> String {
    var out = ["\(jobName) (#\(jobNumber))\(address.isEmpty ? "" : " · \(address)")", "Measured with Keystone (iPhone LiDAR)", ""]
    for level in levels {
     if hasLevels { out.append((Self.levelTitle(level)).uppercased() + " · floor \(Fmt.sf(on(level).floorSF))") }
     for r in on(level).listed {
      out.append(r.name + (parent(of: r).map { " (part of \($0.name))" } ?? "") + (closets(of: r).isEmpty ? "" : " · with its closet\(closets(of: r).count == 1 ? "" : "s") " + r.withClosets(closets(of: r))))
      out.append("  Floor \(Fmt.sf(r.floorAreaSF)) · ceiling \(Fmt.len(r.ceilingHeightFt, units)) · walls \(Fmt.sf(r.netWallAreaSF)) net (\(Fmt.sf(r.wallAreaSF)) gross)")
      out.append("  Ceiling \(Fmt.sf(r.ceilingAreaSF)) · baseboard \(Fmt.lf(r.baseboardLF)) · perimeter \(Fmt.lf(r.perimeterLF))")
      if let n = r.parts, n > 1 { out.append("  " + r.partsLine(n)) }
      for c in r.check ?? [] { out.append("  ! " + c) }
      let ow = (r.doors + r.windows + r.openings).map { "\($0.kind) \(Fmt.len($0.widthFt, units)) × \(Fmt.len($0.heightFt, units))" }
      if !ow.isEmpty { out.append("  " + ow.joined(separator: "; ")) }
      if !r.objects.isEmpty { out.append("  Fixtures: " + r.objects.map { o in o.steps.map { "\(o.kind) (about \($0) steps)" } ?? o.kind }.joined(separator: ", ")) }
      let curved = r.walls.filter { $0.curved == true }
      if !curved.isEmpty { out.append("  Curved wall\(curved.count == 1 ? "" : "s"): " + curved.map { Fmt.len($0.lengthFt, units) }.joined(separator: ", ")) }
      if let c = r.cabinets { out.append("  Cabinets: " + c.line) }
      for x in r.extras ?? [] { out.append("  " + x.line(units)) }
      if let f = r.fixed, !f.isEmpty { out.append("  Put right by hand: " + f.joined(separator: "; ")) }
      if let n = r.notes, !n.isEmpty { out.append("  Notes: \(n)") }
     }
    }
    out.append("")
    out.append("Total: \(rooms.count) rooms · floor \(Fmt.sf(floorSF)) · walls \(Fmt.sf(wallsNetSF)) net · ceiling \(Fmt.sf(ceilingSF)) · baseboard \(Fmt.lf(baseboardLF))")
    if let names = roomsToCheck { out.append("Check before using the totals: \(names)") }
    return out.joined(separator: "\n")
  }
}

extension RoomScan.Cabinets {
  /// "base 13.5 LF · uppers 9 LF · full-height 2 LF · countertop 27 SF"
  var line: String {
    func n(_ v: Double) -> String { v == v.rounded() ? "\(Int(v))" : String(format: "%.1f", v) }
    var bits: [String] = []
    if baseLF > 0 { bits.append("base \(n(baseLF)) LF") }
    if upperLF > 0 { bits.append("uppers \(n(upperLF)) LF") }
    if tallLF > 0 { bits.append("full-height \(n(tallLF)) LF") }
    if counterSF > 0 { bits.append("countertop \(n(counterSF)) SF") }
    return bits.isEmpty ? "none" : bits.joined(separator: " · ")
  }
}

extension RoomScan {
  /// This room and its closets together: "floor 180 SF, walls 520 SF net, baseboard 61 LF".
  func withClosets(_ closets: [RoomScan]) -> String {
    let all = [self] + closets
    let floor = all.reduce(0.0) { $0 + $1.floorAreaSF }, net = all.reduce(0.0) { $0 + $1.netWallAreaSF }, base = all.reduce(0.0) { $0 + $1.baseboardLF }
    return "floor \(Fmt.sf(floor)), walls \(Fmt.sf(net)) net, baseboard \(Fmt.lf(base))"
  }
  func partsLine(_ n: Int) -> String {
    let twice = overlapSF ?? 0
    return "Scanned in \(n) parts" + (twice >= 1 ? "; the \(Fmt.sf(twice)) seen twice is counted once" : "")
  }
}

extension RoomScan.Extra {
  /// "Railing 14' 6" · 38 balusters · 3' 0" tall"
  func line(_ units: String) -> String {
    var bits = [kind.capitalized]
    if let l = lengthFt { bits.append(Fmt.len(l, units) + (kind == "railing" ? " long" : "")) }
    if let c = count { bits.append("\(c) \(kind == "stairs" ? "steps" : kind == "railing" ? "balusters" : "")".trimmingCharacters(in: .whitespaces)) }
    if let w = widthFt { bits.append(Fmt.len(w, units) + " wide") }
    if let h = heightFt { bits.append(Fmt.len(h, units) + " tall") }
    if let n = note, !n.isEmpty { bits.append(n) }
    return bits.joined(separator: " · ")
  }
}

/// How lengths and areas are shown: feet and inches (12' 6") or decimal feet (12.5 ft), Hunter's choice in the menu.
enum Fmt {
  static func len(_ ft: Double, _ units: String) -> String { units == "decimal" ? decimal(ft) + " ft" : Measure.feetInches(ft) }
  /// 12.5 -> "12.5", 8.25 -> "8.25", 8 -> "8.0": what an edit box is filled with, so saving it again changes nothing.
  static func decimal(_ ft: Double) -> String {
    let s = String(format: "%.2f", ft)
    return s.hasSuffix("0") ? String(s.dropLast()) : s
  }
  static func sf(_ v: Double) -> String { "\(Int(v.rounded()).formatted()) SF" }
  static func lf(_ v: Double) -> String { "\(Int(v.rounded()).formatted()) LF" }
}

/// Everything scanned on one job, as it's saved on the phone and uploaded.
struct JobScan: Codable {
  var app = "Keystone Scan"
  var format = 1
  var jobNumber: Int
  var jobName: String
  var address: String
  var rooms: [RoomScan]
  /// The whole house stitched together (a whole-house scan), on the phone in Documents/scans/<job>/.
  var houseModel: String? = nil
  /// Each separate whole-house visit (see HouseSet). `houseModel` is the newest one's 3D model.
  var houses: [HouseSet]? = nil
}

/// One whole-house scan and whatever was added to it later in the same positions: its captured rooms and the phone's
/// map are in Documents/scans/<job>/houses/<id>/, its 3D model beside the rooms' models.
struct HouseSet: Codable {
  var id: String
  var startedAt: Date
  var model: String? = nil
  /// The model is from before the newest rooms were added (putting the house together again didn't work yet).
  var stale: Bool? = nil
  /// The ids of the captured parts in it (RoomScan.pieces).
  var pieces: [String] = []
  /// The level of the house it covers: each level is a scan of its own.
  var level: String? = nil
}

enum Measure {
  static let ft = 3.28084, sf = 10.7639

  private static func r1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
  private static func r2(_ v: Double) -> Double { (v * 100).rounded() / 100 }

  /// Where a surface sits seen from above: its center and the direction it runs (RoomPlan's x axis), in metres.
  private static func plan(_ t: simd_float4x4) -> (center: SIMD2<Double>, dir: SIMD2<Double>) {
    let c = t.columns.3, x = t.columns.0
    let d = SIMD2(Double(x.x), Double(x.z))
    let len = max(1e-6, (d.x * d.x + d.y * d.y).squareRoot())
    return (SIMD2(Double(c.x), Double(c.z)), d / len)
  }

  private static func shoelace(_ p: [SIMD2<Double>]) -> Double {
    guard p.count >= 3 else { return 0 }
    var a = 0.0
    for i in 0..<p.count { let j = (i + 1) % p.count; a += p[i].x * p[j].y - p[j].x * p[i].y }
    return abs(a) / 2
  }

  private static func perimeter(_ p: [SIMD2<Double>]) -> Double {
    guard p.count >= 2 else { return 0 }
    return (0..<p.count).reduce(0) { s, i in let a = p[i], b = p[(i + 1) % p.count]; return s + ((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)).squareRoot() }
  }

  /// The floor outline from above, in metres: RoomPlan's floor polygon when it has one, else the walls' corners in
  /// order around the room's middle.
  private static func outline(_ room: CapturedRoom) -> [SIMD2<Double>] {
    if let floor = room.floors.first, floor.polygonCorners.count >= 3 {
      return floor.polygonCorners.map { c in
        let w = floor.transform * SIMD4<Float>(c.x, c.y, c.z, 1)
        return SIMD2(Double(w.x), Double(w.z))
      }
    }
    var pts: [SIMD2<Double>] = []
    for w in room.walls {
      let (c, d) = plan(w.transform), half = Double(w.dimensions.x) / 2
      pts.append(c - d * half); pts.append(c + d * half)
    }
    guard !pts.isEmpty else { return [] }
    let mid = pts.reduce(SIMD2<Double>(0, 0), +) / Double(pts.count)
    // Wall ends meet at corners: keep one point per corner, then go around.
    var corners: [SIMD2<Double>] = []
    for p in pts where !corners.contains(where: { simd_distance($0, p) < 0.25 }) { corners.append(p) }
    return corners.sorted { atan2($0.y - mid.y, $0.x - mid.x) < atan2($1.y - mid.y, $1.x - mid.x) }
  }

  private static func name(_ c: Any) -> String {
    // "door(isOpen: false)" -> "door"; "washerDryer" -> "washer dryer"
    let s = String(describing: c).components(separatedBy: "(").first ?? ""
    return s.replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression).lowercased()
  }

  /// A wall's length in metres: along the curve for a curved wall (RoomPlan's width is then the straight line
  /// between its ends), else its width.
  private static func length(_ w: CapturedRoom.Surface) -> Double {
    if let c = w.curve {
      let a = abs(c.endAngle.converted(to: .radians).value - c.startAngle.converted(to: .radians).value)
      let arc = Double(c.radius) * a
      if a > 0.01, arc > Double(w.dimensions.x) { return arc }
    }
    return Double(w.dimensions.x)
  }

  /// A wall's area in square metres: from its corner outline when it isn't a plain rectangle (a sloped or vaulted
  /// top), else length × height.
  private static func area(_ w: CapturedRoom.Surface) -> (m2: Double, shaped: Bool) {
    let rect = length(w) * Double(w.dimensions.y)
    if w.curve == nil, w.polygonCorners.count >= 3 {
      let a = shoelace(w.polygonCorners.map { SIMD2(Double($0.x), Double($0.y)) })
      if a > 0.1, abs(a - rect) > 0.05 * rect { return (a, true) }
    }
    return (rect, false)
  }

  static func room(_ room: CapturedRoom, name roomName: String) -> RoomScan {
    let outlineM = outline(room)
    let heights = room.walls.map { Double($0.dimensions.y) }
    let ceiling = heights.max() ?? 0
    let wallArea = room.walls.reduce(0.0) { $0 + area($1).m2 }
    func openings(_ list: [CapturedRoom.Surface], _ kind: String) -> [RoomScan.Opening] {
      list.map { s in
        let (c, d) = plan(s.transform)
        return .init(kind: kind, widthFt: r1(Double(s.dimensions.x) * ft), heightFt: r1(Double(s.dimensions.y) * ft), center: [r2(c.x * ft), r2(c.y * ft)], along: [r2(d.x), r2(d.y)])
      }
    }
    let holes = (room.doors + room.windows + room.openings).reduce(0.0) { $0 + Double($1.dimensions.x * $1.dimensions.y) }
    let floorM2 = shoelace(outlineM)
    let bottoms = room.walls.map { Double($0.transform.columns.3.y) - Double($0.dimensions.y) / 2 }
    let level: Double? = room.floors.first.map { Double($0.transform.columns.3.y) } ?? bottoms.min()
    let perimM = room.walls.isEmpty ? perimeter(outlineM) : room.walls.reduce(0.0) { $0 + length($1) }
    var out = RoomScan(
      name: roomName,
      scannedAt: Date(),
      ceilingHeightFt: r1(ceiling * ft),
      floorAreaSF: r1(floorM2 * sf),
      perimeterLF: r1(perimM * ft),
      wallAreaSF: r1(wallArea * sf),
      netWallAreaSF: r1(max(0, wallArea - holes) * sf),
      ceilingAreaSF: r1(floorM2 * sf),
      walls: room.walls.map { w in
        let (c, d) = plan(w.transform), half = Double(w.dimensions.x) / 2
        let a = c - d * half, b = c + d * half
        let shape = area(w)
        return .init(lengthFt: r1(length(w) * ft), heightFt: r1(Double(w.dimensions.y) * ft), start: [r2(a.x * ft), r2(a.y * ft)], end: [r2(b.x * ft), r2(b.y * ft)],
                     curved: w.curve != nil ? true : nil, radiusFt: w.curve.map { r1(Double($0.radius) * ft) }, areaSF: shape.shaped ? r1(shape.m2 * sf) : nil)
      },
      doors: openings(room.doors, "door"),
      windows: openings(room.windows, "window"),
      openings: openings(room.openings, "opening"),
      objects: room.objects.map { o in
        let (c, d) = plan(o.transform)
        // Stairs: RoomPlan gives the flight's box; its height is the total rise, so the steps are about rise / 7½".
        let riseIn = Double(o.dimensions.y) * ft * 12
        let steps = o.category == .stairs && riseIn > 6 ? max(1, Int((riseIn / 7.5).rounded())) : nil
        return .init(kind: name(o.category), widthFt: r1(Double(o.dimensions.x) * ft), depthFt: r1(Double(o.dimensions.z) * ft), heightFt: r1(Double(o.dimensions.y) * ft), center: [r2(c.x * ft), r2(c.y * ft)], along: [r2(d.x), r2(d.y)], steps: steps,
                     bottomFt: level.map { r2((Double(o.transform.columns.3.y) - Double(o.dimensions.y) / 2 - $0) * ft) })
      },
      outline: outlineM.map { [r2($0.x * ft), r2($0.y * ft)] }
    )
    out.floorFt = level.map { r2($0 * ft) }
    if out.walls.contains(where: { $0.areaSF != nil }) { out.slopedCeiling = true }
    return out
  }

  /// The kind of room Apple thinks it is (iOS 17 room sections), as a name to start from.
  static func roomType(_ room: CapturedRoom) -> String? {
    for section in room.sections {
      switch section.label {
      case .kitchen: return "Kitchen"
      case .bathroom: return "Bathroom"
      case .bedroom: return "Bedroom"
      case .livingRoom: return "Living Room"
      case .diningRoom: return "Dining Room"
      default: continue
      }
    }
    return nil
  }

  /// 12.5 -> 12' 6"
  static func feetInches(_ v: Double) -> String {
    let total = Int((v * 12).rounded())
    return "\(total / 12)' \(total % 12)\""
  }

  /// What he typed as feet: 8.25, 8,25, 8' 3", 8'3, 8 ft 3 in, 99" or 8' 3.5". nil when it isn't a length.
  static func parseFeet(_ text: String) -> Double? {
    var s = text.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    for (a, b) in [("\u{2019}", "'"), ("\u{2032}", "'"), ("\u{201D}", "\""), ("\u{2033}", "\""), ("''", "\""), ("feet", "'"), ("foot", "'"), ("ft", "'"), ("inches", "\""), ("inch", "\""), ("in", "\""), (",", ".")] {
      s = s.replacingOccurrences(of: a, with: b)
    }
    func num(_ v: String) -> Double? { Double(v.trimmingCharacters(in: .whitespaces)).flatMap { $0 >= 0 ? $0 : nil } }
    if let mark = s.firstIndex(of: "'") {
      guard let feet = num(String(s[..<mark])) else { return nil }
      let rest = s[s.index(after: mark)...].replacingOccurrences(of: "\"", with: "").trimmingCharacters(in: .whitespaces)
      if rest.isEmpty { return feet > 0 ? feet : nil }
      guard let inches = num(rest), inches < 12, feet + inches > 0 else { return nil }
      return feet + inches / 12
    }
    if s.hasSuffix("\"") { return num(String(s.dropLast())).flatMap { $0 > 0 ? $0 / 12 : nil } }
    return num(s).flatMap { $0 > 0 ? $0 : nil }
  }
}

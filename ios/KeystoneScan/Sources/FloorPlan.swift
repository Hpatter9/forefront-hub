import UIKit

/// The job's sketch, drawn like a real floor plan. Rooms scanned on the same walk of a level know where they are, so
/// they go on one plan of that level: in their real places, at one scale, turned square to the page. A room scanned on
/// its own is drawn on its own. On all of them: a 1-foot grid, thick walls with their lengths, door openings with
/// their swing, windows as glass in the wall, and the fixtures the scanner saw, to size.
enum FloorPlan {
  /// Something on the page: a level's heading, a plan of rooms in their places, or one or two rooms on their own.
  private enum Block { case heading(String), plan([RoomScan]), cells([RoomScan]) }

  static func image(_ scan: JobScan) -> UIImage {
    let cell: CGFloat = 1000, header: CGFloat = 150
    let wide: CGFloat = scan.rooms.count > 1 ? cell * 2 : cell
    var blocks: [Block] = []
    for level in scan.levels {
      let on = scan.on(level)
      if scan.hasLevels { blocks.append(.heading("\(JobScan.levelTitle(level)) · \(Fmt.sf(on.floorSF)) floor")) }
      var alone: [RoomScan] = []
      for group in groups(on.rooms) { if group.count > 1 { blocks.append(.plan(group)) } else { alone += group } }
      for i in stride(from: 0, to: alone.count, by: 2) { blocks.append(.cells(Array(alone[i..<min(i + 2, alone.count)]))) }
    }
    func height(_ b: Block) -> CGFloat {
      switch b {
      case .heading: return 90
      case .plan(let rooms): return planSize(rooms, width: wide, most: 1500).height
      case .cells: return cell
      }
    }
    let size = CGSize(width: wide, height: header + max(cell, blocks.reduce(0) { $0 + height($1) }))
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
      let g = ctx.cgContext
      UIColor.white.setFill(); g.fill(CGRect(origin: .zero, size: size))
      let title = scan.jobNumber > 0 ? "#\(scan.jobNumber) \(scan.jobName)" : scan.jobName
      title.draw(at: CGPoint(x: 40, y: 30), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 44), .foregroundColor: UIColor.black])
      let sub = [scan.address, "Measured with Keystone (iPhone LiDAR), \(DateFormatter.localizedString(from: Date(), dateStyle: .medium, timeStyle: .none))"].filter { !$0.isEmpty }.joined(separator: " · ")
      sub.draw(at: CGPoint(x: 40, y: 92), withAttributes: [.font: UIFont.systemFont(ofSize: 26), .foregroundColor: UIColor.darkGray])
      var y = header
      for b in blocks {
        let h = height(b)
        switch b {
        case .heading(let t):
          UIColor(white: 0.93, alpha: 1).setFill(); g.fill(CGRect(x: 40, y: y + 10, width: wide - 80, height: 64))
          t.draw(at: CGPoint(x: 60, y: y + 20), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 36), .foregroundColor: UIColor.black])
        case .plan(let rooms):
          drawPlan(rooms, in: CGRect(x: 0, y: y, width: wide, height: h), g)
        case .cells(let rooms):
          for (i, room) in rooms.enumerated() {
            draw(room, in: CGRect(x: CGFloat(i) * cell, y: y, width: cell, height: cell).insetBy(dx: 60, dy: 60), g)
          }
        }
        y += h
      }
    }
  }

  // MARK: - Rooms in their places

  /// The rooms by the plan they go on (Levels.plans), each plan turned so its walls run straight on the page.
  static func groups(_ rooms: [RoomScan]) -> [[RoomScan]] {
    Levels.plans(rooms).map { group in
      let these = group.map { rooms[$0] }, angle = Levels.turn(these)
      return these.map { spun($0, angle) }
    }
  }

  /// A room turned about the scan's zero, with everything in it and where its photos were taken.
  static func spun(_ room: RoomScan, _ angle: Double) -> RoomScan {
    guard abs(angle) > 0.0001 else { return room }
    func t(_ p: [Double]) -> [Double] { p.count == 2 ? Levels.spin(p, angle) : p }
    var r = room
    r.walls = r.walls.map { var w = $0; w.start = t(w.start); w.end = t(w.end); return w }
    func holes(_ list: [RoomScan.Opening]) -> [RoomScan.Opening] { list.map { var o = $0; o.center = t(o.center); o.along = t(o.along); return o } }
    r.doors = holes(r.doors); r.windows = holes(r.windows); r.openings = holes(r.openings)
    r.objects = r.objects.map { var o = $0; o.center = o.center.map(t); o.along = o.along.map(t); return o }
    r.outline = r.outline.map(t)
    r.partOutlines = r.partOutlines.map { $0.map { $0.map(t) } }
    r.photos = r.photos.map { $0.map { p in
      var q = p
      if let x = p.x, let z = p.z { let v = t([x, z]); q.x = v[0]; q.z = v[1] }
      if let x = p.markX, let z = p.markZ { let v = t([x, z]); q.markX = v[0]; q.markZ = v[1] }
      if let h = p.heading { q.heading = (h + angle * 180 / .pi + 720).truncatingRemainder(dividingBy: 360) }
      return q
    } }
    return r
  }

  private static let margin: CGFloat = 60

  /// How big a plan is on the page, and how many points a foot is.
  static func planSize(_ rooms: [RoomScan], width: CGFloat, most: CGFloat) -> (height: CGFloat, k: CGFloat) {
    let b = box(rooms), w = CGFloat(max(1, b[2] - b[0])), h = CGFloat(max(1, b[3] - b[1]))
    let k = min((width - margin * 2) / w, (most - margin * 2) / h, 80)
    return (h * k + margin * 2, k)
  }

  private static func box(_ rooms: [RoomScan]) -> [Double] {
    let pts = rooms.flatMap { r in r.walls.flatMap { [$0.start, $0.end] } + (r.partOutlines ?? [r.outline]).flatMap { $0 } }.filter { $0.count == 2 }
    guard let x0 = pts.map({ $0[0] }).min(), let x1 = pts.map({ $0[0] }).max(), let y0 = pts.map({ $0[1] }).min(), let y1 = pts.map({ $0[1] }).max() else { return [0, 0, 1, 1] }
    return [x0, y0, x1, y1]
  }

  /// Draws rooms in their real places. Hands back where each room's name went, by the room's id (for a link).
  @discardableResult
  static func drawPlan(_ rooms: [RoomScan], in area: CGRect, _ g: CGContext) -> [UUID: CGRect] {
    let b = box(rooms), k = planSize(rooms, width: area.width, most: area.height).k
    let ox = area.midX - CGFloat(b[0] + b[2]) / 2 * k, oy = area.midY - CGFloat(b[1] + b[3]) / 2 * k
    let pen = Pen(k: k, ox: ox, oy: oy, wall: max(5, min(12, k * 0.3)), shared: true)
    // Layer by layer, so one room's floor or wall never covers its neighbour's door.
    for r in rooms { floor(r, pen, g) }
    for r in rooms { fixtures(r, pen, g) }
    for r in rooms { walls(r, pen, g) }
    for r in rooms { holes(r, pen, g) }
    for r in rooms { lengths(r, pen, g) }
    var names: [UUID: CGRect] = [:]
    for r in rooms {
      let shapes = Spaces.shapes(r)
      if shapes.isEmpty { continue }
      let at = Levels.inner(shapes), free = shapes.filter { Spaces.inside(at[0], at[1], $0) }.map { Levels.toSide(at, $0) }.max() ?? 2
      let low = !(r.check ?? []).filter { $0.hasPrefix("Check") }.isEmpty
      let lines = [r.name, "\(Int(r.floorAreaSF.rounded())) SF · \(Measure.feetInches(r.ceilingHeightFt)) high"] + (low ? ["check this size"] : [])
      let big: CGFloat = 28
      let widest = lines.enumerated().map { ($0.element as NSString).size(withAttributes: [.font: font($0.offset, big)]).width }.max() ?? 1
      let fs = max(12, big * min(1, CGFloat(free) * 2 * k * 0.9 / widest))
      let sizes = lines.enumerated().map { ($0.element as NSString).size(withAttributes: [.font: font($0.offset, fs)]) }
      let c = pen.p(at), tall = sizes.reduce(0) { $0 + $1.height }, w = sizes.map(\.width).max() ?? 0
      let back = CGRect(x: c.x - w / 2 - 6, y: c.y - tall / 2 - 3, width: w + 12, height: tall + 6)
      UIColor.white.withAlphaComponent(0.8).setFill(); UIBezierPath(roundedRect: back, cornerRadius: 6).fill()
      var y = c.y - tall / 2
      for (i, t) in lines.enumerated() {
        (t as NSString).draw(at: CGPoint(x: c.x - sizes[i].width / 2, y: y), withAttributes: [.font: font(i, fs), .foregroundColor: i == 0 ? UIColor.black : i == 2 ? UIColor.systemRed : UIColor.darkGray])
        y += sizes[i].height
      }
      names[r.id] = back
    }
    return names
  }
  private static func font(_ line: Int, _ size: CGFloat) -> UIFont { line == 0 ? .boldSystemFont(ofSize: size) : .systemFont(ofSize: size * 0.78) }

  // MARK: - Drawing

  private static let wallColor = UIColor(white: 0.18, alpha: 1)
  private static let floorColor = UIColor(red: 0.96, green: 0.93, blue: 0.87, alpha: 1)
  private static let gridColor = UIColor(red: 0.85, green: 0.81, blue: 0.74, alpha: 1)
  private static let dimColor = UIColor(red: 0.05, green: 0.25, blue: 0.55, alpha: 1)

  /// Where feet land on the page and how thick a wall is. `shared`: other rooms are around this one, so lengths go
  /// inside the room, along the wall.
  private struct Pen {
    let k: CGFloat, ox: CGFloat, oy: CGFloat, wall: CGFloat, shared: Bool
    func p(_ v: [Double]) -> CGPoint { CGPoint(x: ox + CGFloat(v[0]) * k, y: oy + CGFloat(v[1]) * k) }
  }

  /// Draws one room in `box` and hands back where a point in the room (feet, seen from above) lands on the drawing.
  @discardableResult
  static func draw(_ room: RoomScan, in frame: CGRect, _ g: CGContext) -> ((Double, Double) -> CGPoint)? {
    let b = box([room])
    guard !room.walls.isEmpty || !(room.partOutlines ?? [room.outline]).allSatisfy(\.isEmpty) else { return nil }
    // Leave room at the top for the name and sizes, and around the outside for the wall lengths.
    let area = CGRect(x: frame.minX + 50, y: frame.minY + 150, width: frame.width - 100, height: frame.height - 200)
    let k = min(area.width / CGFloat(max(1, b[2] - b[0])), area.height / CGFloat(max(1, b[3] - b[1])))
    let pen = Pen(k: k, ox: area.midX - CGFloat(b[0] + b[2]) / 2 * k, oy: area.midY - CGFloat(b[1] + b[3]) / 2 * k, wall: 12, shared: false)
    floor(room, pen, g)
    fixtures(room, pen, g)
    walls(room, pen, g)
    lengths(room, pen, g)
    holes(room, pen, g)

    // The room's name and sizes at the top of its box.
    var lines = [room.name,
                 "\(Int(room.floorAreaSF.rounded())) SF floor · \(Int(room.perimeterLF.rounded())) LF · ceiling \(Measure.feetInches(room.ceilingHeightFt))",
                 "Walls \(Int(room.netWallAreaSF.rounded())) SF net · baseboard \(Int(room.baseboardLF.rounded())) LF · \(room.doors.count) doors · \(room.windows.count) windows"]
    let checks = room.check ?? []
    if checks.contains(where: { $0.hasPrefix("Check") }) { lines.append("Check this size before using it") } else if !checks.isEmpty { lines.append("Sloped ceiling: flat area shown") }
    var ty = frame.minY
    for (i, t) in lines.enumerated() {
      let attrs: [NSAttributedString.Key: Any] = [.font: i == 0 ? UIFont.boldSystemFont(ofSize: 34) : UIFont.systemFont(ofSize: 22), .foregroundColor: i == 0 ? UIColor.black : i == 3 ? UIColor.systemRed : UIColor.darkGray]
      let s = (t as NSString).size(withAttributes: attrs)
      (t as NSString).draw(at: CGPoint(x: frame.midX - s.width / 2, y: ty), withAttributes: attrs)
      ty += s.height + 4
    }
    return { x, y in pen.p([x, y]) }
  }

  private static func floor(_ room: RoomScan, _ pen: Pen, _ g: CGContext) {
    let k = pen.k
    func p(_ v: [Double]) -> CGPoint { pen.p(v) }
    // The floor, with a 1-foot grid on it.
    let outlines = (room.partOutlines ?? [room.outline]).filter { $0.count >= 3 }
    let b = box([room]), minX = b[0], minY = b[1], maxX = b[2], maxY = b[3]
    let floor = CGMutablePath()
    if !outlines.isEmpty {
      for outline in outlines {
        // All drawn the same way round, so where two parts overlap is floor too, not a hole.
        let ring: [[Double]] = Spaces.signedArea(outline) < 0 ? outline.reversed() : outline
        floor.move(to: p(ring[0])); for v in ring.dropFirst() { floor.addLine(to: p(v)) }; floor.closeSubpath()
      }
    } else {
      floor.addRect(CGRect(x: p([minX, minY]).x, y: p([minX, minY]).y, width: CGFloat(maxX - minX) * k, height: CGFloat(maxY - minY) * k))
    }
    g.saveGState()
    g.addPath(floor); floorColor.setFill(); g.fillPath()
    g.addPath(floor); g.clip()
    g.setStrokeColor(gridColor.cgColor); g.setLineWidth(1)
    var x = floor_(minX); while x <= maxX { g.move(to: p([x, minY])); g.addLine(to: p([x, maxY])); x += 1 }
    var y = floor_(minY); while y <= maxY { g.move(to: p([minX, y])); g.addLine(to: p([maxX, y])); y += 1 }
    g.strokePath()
    g.restoreGState()
  }

  private static func fixtures(_ room: RoomScan, _ pen: Pen, _ g: CGContext) {
    let k = pen.k
    func p(_ v: [Double]) -> CGPoint { pen.p(v) }
    // Fixtures (tub, toilet, vanity, cabinets, appliances...) drawn to size, facing the way they face.
    for o in room.objects {
      guard let c = o.center, c.count == 2 else { continue }
      let a = (o.along?.count == 2) ? atan2(CGFloat(o.along![1]), CGFloat(o.along![0])) : 0
      g.saveGState()
      let at = p(c)
      g.translateBy(x: at.x, y: at.y); g.rotate(by: a)
      let r = CGRect(x: -CGFloat(o.widthFt) * k / 2, y: -CGFloat(o.depthFt) * k / 2, width: CGFloat(o.widthFt) * k, height: CGFloat(o.depthFt) * k)
      let shape = UIBezierPath(roundedRect: r, cornerRadius: min(10, r.height / 4))
      UIColor(white: 0.9, alpha: 1).setFill(); shape.fill()
      UIColor(white: 0.45, alpha: 1).setStroke(); shape.lineWidth = 2; shape.stroke()
      g.restoreGState()
      let label = o.kind as NSString
      let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: pen.shared ? 13 : 18, weight: .medium), .foregroundColor: UIColor(white: 0.3, alpha: 1)]
      let s = label.size(withAttributes: attrs)
      if pen.shared && s.width > max(r.width, r.height) { continue } // no room for its name on a whole level
      label.draw(at: CGPoint(x: at.x - s.width / 2, y: at.y - s.height / 2), withAttributes: attrs)
    }
  }

  private static func walls(_ room: RoomScan, _ pen: Pen, _ g: CGContext) {
    g.setLineCap(.square)
    g.setStrokeColor(wallColor.cgColor); g.setLineWidth(pen.wall)
    for w in room.walls { g.move(to: pen.p(w.start)); g.addLine(to: pen.p(w.end)) }
    g.strokePath()
  }

  /// Each wall's length: outside a room on its own; on a level's plan inside the room, along the wall, where it fits.
  private static func lengths(_ room: RoomScan, _ pen: Pen, _ g: CGContext) {
    let b = box([room]), mid = pen.p([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2])
    for w in room.walls {
      let a = pen.p(w.start), b = pen.p(w.end), m = CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
      var nx = -(b.y - a.y), ny = b.x - a.x
      let n = max(1, (nx * nx + ny * ny).squareRoot()); nx /= n; ny /= n
      if hypot(m.x + nx - mid.x, m.y + ny - mid.y) < hypot(m.x - mid.x, m.y - mid.y) { nx = -nx; ny = -ny }
      let label = Measure.feetInches(w.lengthFt) as NSString
      var attrs: [NSAttributedString.Key: Any] = [.font: UIFont.boldSystemFont(ofSize: pen.shared ? 17 : 24), .foregroundColor: dimColor]
      if !pen.shared { attrs[.backgroundColor] = UIColor.white }
      let s = label.size(withAttributes: attrs)
      guard pen.shared else {
        label.draw(at: CGPoint(x: m.x + nx * 32 - s.width / 2, y: m.y + ny * 32 - s.height / 2), withAttributes: attrs)
        continue
      }
      if hypot(b.x - a.x, b.y - a.y) < s.width + 10 { continue }
      // Read from the bottom or the right-hand side of the page, never upside down. The floor says which side is in.
      let step = 0.5 / max(0.01, Spaces.distance(w.start, w.end)), mx = (w.start[0] + w.end[0]) / 2, my = (w.start[1] + w.end[1]) / 2
      let side = [mx - (w.end[1] - w.start[1]) * step, my + (w.end[0] - w.start[0]) * step]
      let other = [mx + (w.end[1] - w.start[1]) * step, my - (w.end[0] - w.start[0]) * step]
      let shapes = Spaces.shapes(room)
      let inSide = shapes.contains { Spaces.inside(side[0], side[1], $0) }, inOther = shapes.contains { Spaces.inside(other[0], other[1], $0) }
      if inSide != inOther { let q = pen.p(inSide ? side : other), l = max(0.01, hypot(q.x - m.x, q.y - m.y)); nx = -(q.x - m.x) / l; ny = -(q.y - m.y) / l }
      var turn = atan2(b.y - a.y, b.x - a.x)
      if turn > .pi / 2 - 0.01 { turn -= .pi } else if turn < -.pi / 2 - 0.01 { turn += .pi }
      let off = pen.wall / 2 + s.height / 2 + 2
      g.saveGState()
      g.translateBy(x: m.x - nx * off, y: m.y - ny * off); g.rotate(by: turn)
      label.draw(at: CGPoint(x: -s.width / 2, y: -s.height / 2), withAttributes: attrs)
      g.restoreGState()
    }
  }

  private static func holes(_ room: RoomScan, _ pen: Pen, _ g: CGContext) {
    func p(_ v: [Double]) -> CGPoint { pen.p(v) }
    let around = box([room]), mid = pen.p([(around[0] + around[2]) / 2, (around[1] + around[3]) / 2])
    // Doors: a gap in the wall and the swing into the room. Windows: glass in the wall. Openings: a gap.
    for (list, kind) in [(room.doors, 0), (room.windows, 1), (room.openings, 2)] {
      for o in list where o.center.count == 2 && o.along.count == 2 {
        let half = o.widthFt / 2
        let a = p([o.center[0] - o.along[0] * half, o.center[1] - o.along[1] * half]), b = p([o.center[0] + o.along[0] * half, o.center[1] + o.along[1] * half])
        g.setStrokeColor(UIColor.white.cgColor); g.setLineWidth(pen.wall + 2); g.setLineCap(.butt)
        g.move(to: a); g.addLine(to: b); g.strokePath()
        switch kind {
        case 0:
          // The leaf, hinged at one end, open into the room, and its quarter-circle swing.
          let r = hypot(b.x - a.x, b.y - a.y)
          var nx = -(b.y - a.y) / max(1, r), ny = (b.x - a.x) / max(1, r)
          if hypot(a.x + nx * 10 - mid.x, a.y + ny * 10 - mid.y) > hypot(a.x - mid.x, a.y - mid.y) { nx = -nx; ny = -ny }
          let open = CGPoint(x: a.x + nx * r, y: a.y + ny * r)
          g.setStrokeColor(wallColor.cgColor); g.setLineWidth(3)
          g.move(to: a); g.addLine(to: open); g.strokePath()
          let start = atan2(b.y - a.y, b.x - a.x), end = atan2(open.y - a.y, open.x - a.x)
          var d = end - start
          while d > .pi { d -= 2 * .pi }
          while d < -.pi { d += 2 * .pi }
          g.setLineWidth(1.5); g.setLineDash(phase: 0, lengths: [6, 5])
          g.addArc(center: a, radius: r, startAngle: start, endAngle: start + d, clockwise: d < 0)
          g.strokePath(); g.setLineDash(phase: 0, lengths: [])
        case 1:
          g.setStrokeColor(UIColor.systemBlue.cgColor); g.setLineWidth(3)
          let off = CGFloat(4), len = hypot(b.x - a.x, b.y - a.y)
          let nx = -(b.y - a.y) / max(1, len) * off, ny = (b.x - a.x) / max(1, len) * off
          for sgn in [CGFloat(1), -1] { g.move(to: CGPoint(x: a.x + nx * sgn, y: a.y + ny * sgn)); g.addLine(to: CGPoint(x: b.x + nx * sgn, y: b.y + ny * sgn)) }
          g.strokePath()
        default:
          g.setStrokeColor(UIColor.gray.cgColor); g.setLineWidth(2); g.setLineDash(phase: 0, lengths: [8, 6])
          g.move(to: a); g.addLine(to: b); g.strokePath(); g.setLineDash(phase: 0, lengths: [])
        }
      }
    }
  }

  private static func floor_(_ v: Double) -> Double { v.rounded(.down) }
}

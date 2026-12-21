import UIKit

/// The job's sketch, drawn like a real floor plan: each scanned room from above on a 1-foot grid, thick walls with
/// each wall's length, door openings with their swing, windows as glass in the wall, the fixtures the scanner saw
/// drawn to size, and the room's name and sizes. Two rooms to a row on a white page (it goes in the estimate).
enum FloorPlan {
  static func image(_ scan: JobScan) -> UIImage {
    let cell: CGFloat = 1000, pad: CGFloat = 60, header: CGFloat = 150
    let cols = scan.rooms.count > 1 ? 2 : 1
    let rows = max(1, Int(ceil(Double(scan.rooms.count) / Double(cols))))
    let size = CGSize(width: CGFloat(cols) * cell, height: header + CGFloat(rows) * cell)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
      let g = ctx.cgContext
      UIColor.white.setFill(); g.fill(CGRect(origin: .zero, size: size))
      let title = scan.jobNumber > 0 ? "#\(scan.jobNumber) \(scan.jobName)" : scan.jobName
      title.draw(at: CGPoint(x: 40, y: 30), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 44), .foregroundColor: UIColor.black])
      let sub = [scan.address, "Measured with Keystone (iPhone LiDAR), \(DateFormatter.localizedString(from: Date(), dateStyle: .medium, timeStyle: .none))"].filter { !$0.isEmpty }.joined(separator: " · ")
      sub.draw(at: CGPoint(x: 40, y: 92), withAttributes: [.font: UIFont.systemFont(ofSize: 26), .foregroundColor: UIColor.darkGray])
      for (i, room) in scan.rooms.enumerated() {
        let box = CGRect(x: CGFloat(i % cols) * cell, y: header + CGFloat(i / cols) * cell, width: cell, height: cell)
        draw(room, in: box.insetBy(dx: pad, dy: pad), g)
      }
    }
  }

  private static let wallColor = UIColor(white: 0.18, alpha: 1)
  private static let floorColor = UIColor(red: 0.96, green: 0.93, blue: 0.87, alpha: 1)
  private static let gridColor = UIColor(red: 0.85, green: 0.81, blue: 0.74, alpha: 1)
  private static let dimColor = UIColor(red: 0.05, green: 0.25, blue: 0.55, alpha: 1)

  /// Draws one room in `box` and hands back where a point in the room (feet, seen from above) lands on the drawing.
  @discardableResult
  static func draw(_ room: RoomScan, in box: CGRect, _ g: CGContext) -> ((Double, Double) -> CGPoint)? {
    // A big room put back together from parts has each part's floor instead of one outline.
    let outlines = (room.partOutlines ?? [room.outline]).filter { $0.count >= 3 }
    let pts = room.walls.flatMap { [$0.start, $0.end] } + outlines.flatMap { $0 }
    guard let minX = pts.map({ $0[0] }).min(), let maxX = pts.map({ $0[0] }).max(), let minY = pts.map({ $0[1] }).min(), let maxY = pts.map({ $0[1] }).max() else { return nil }
    // Leave room at the top for the name and sizes, and around the outside for the wall lengths.
    let area = CGRect(x: box.minX + 50, y: box.minY + 150, width: box.width - 100, height: box.height - 200)
    let k = min(area.width / CGFloat(max(1, maxX - minX)), area.height / CGFloat(max(1, maxY - minY)))
    let ox = area.midX - CGFloat(minX + maxX) / 2 * k, oy = area.midY - CGFloat(minY + maxY) / 2 * k
    func p(_ v: [Double]) -> CGPoint { CGPoint(x: ox + CGFloat(v[0]) * k, y: oy + CGFloat(v[1]) * k) }
    let mid = CGPoint(x: ox + CGFloat(minX + maxX) / 2 * k, y: oy + CGFloat(minY + maxY) / 2 * k)

    // The floor, with a 1-foot grid on it.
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
      let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 18, weight: .medium), .foregroundColor: UIColor(white: 0.3, alpha: 1)]
      let s = label.size(withAttributes: attrs)
      label.draw(at: CGPoint(x: at.x - s.width / 2, y: at.y - s.height / 2), withAttributes: attrs)
    }

    // Walls, thick, each with its length outside the room.
    g.setLineCap(.square)
    for w in room.walls {
      let a = p(w.start), b = p(w.end)
      g.setStrokeColor(wallColor.cgColor); g.setLineWidth(12)
      g.move(to: a); g.addLine(to: b); g.strokePath()
      let m = CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
      var nx = -(b.y - a.y), ny = b.x - a.x
      let n = max(1, (nx * nx + ny * ny).squareRoot()); nx /= n; ny /= n
      if hypot(m.x + nx - mid.x, m.y + ny - mid.y) < hypot(m.x - mid.x, m.y - mid.y) { nx = -nx; ny = -ny }
      let label = Measure.feetInches(w.lengthFt) as NSString
      let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.boldSystemFont(ofSize: 24), .foregroundColor: dimColor, .backgroundColor: UIColor.white]
      let s = label.size(withAttributes: attrs)
      label.draw(at: CGPoint(x: m.x + nx * 32 - s.width / 2, y: m.y + ny * 32 - s.height / 2), withAttributes: attrs)
    }

    // Doors: a gap in the wall and the swing into the room. Windows: glass in the wall. Openings: a gap.
    for (list, kind) in [(room.doors, 0), (room.windows, 1), (room.openings, 2)] {
      for o in list where o.center.count == 2 && o.along.count == 2 {
        let half = o.widthFt / 2
        let a = p([o.center[0] - o.along[0] * half, o.center[1] - o.along[1] * half]), b = p([o.center[0] + o.along[0] * half, o.center[1] + o.along[1] * half])
        g.setStrokeColor(UIColor.white.cgColor); g.setLineWidth(14); g.setLineCap(.butt)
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

    // The room's name and sizes at the top of its box.
    var lines = [room.name,
                 "\(Int(room.floorAreaSF.rounded())) SF floor · \(Int(room.perimeterLF.rounded())) LF · ceiling \(Measure.feetInches(room.ceilingHeightFt))",
                 "Walls \(Int(room.netWallAreaSF.rounded())) SF net · baseboard \(Int(room.baseboardLF.rounded())) LF · \(room.doors.count) doors · \(room.windows.count) windows"]
    let checks = room.check ?? []
    if checks.contains(where: { $0.hasPrefix("Check") }) { lines.append("Check this size before using it") } else if !checks.isEmpty { lines.append("Sloped ceiling: flat area shown") }
    var ty = box.minY
    for (i, t) in lines.enumerated() {
      let attrs: [NSAttributedString.Key: Any] = [.font: i == 0 ? UIFont.boldSystemFont(ofSize: 34) : UIFont.systemFont(ofSize: 22), .foregroundColor: i == 0 ? UIColor.black : i == 3 ? UIColor.systemRed : UIColor.darkGray]
      let s = (t as NSString).size(withAttributes: attrs)
      (t as NSString).draw(at: CGPoint(x: box.midX - s.width / 2, y: ty), withAttributes: attrs)
      ty += s.height + 4
    }
    return { x, y in CGPoint(x: ox + CGFloat(x) * k, y: oy + CGFloat(y) * k) }
  }

  private static func floor_(_ v: Double) -> Double { v.rounded(.down) }
}

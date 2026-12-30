import Foundation

/// Working out one room from several overlapping parts. A big room is scanned in parts (Capture.swift splits it before
/// Apple's scanner fills up) and each new part measures some of what the last one already had. The parts share the same
/// positions, so their floors can be laid over each other and what was seen twice counted once.
///
/// Kept to plain arithmetic on plain arrays on purpose: test/scan-spaces.test.ts turns this file into JavaScript and
/// runs it on made-up rooms, because there's no Swift compiler on the machine it's written on. Points are [x, y] in feet.
enum Spaces {
  /// Two parts' views of one wall can sit this far apart (the phone's idea of where it is drifts a little).
  static let sameWallFt = 1.0
  /// A leftover bit of wall shorter than this is the same drift, not more wall.
  static let scrapFt = 0.5
  /// Floors overlapping by less than this are two rooms side by side, not one room in two parts.
  static let sameRoomSF = 3.0

  static func round2(_ v: Double) -> Double { return (v * 100).rounded() / 100 }
  static func round1(_ v: Double) -> Double { return (v * 10).rounded() / 10 }

  /// The area inside a shape; negative when its corners go around the other way.
  static func signedArea(_ poly: [[Double]]) -> Double {
    var a = 0.0
    for i in 0..<poly.count {
      let p = poly[i]
      let q = poly[(i + 1) % poly.count]
      a += p[0] * q[1] - q[0] * p[1]
    }
    return a / 2
  }

  /// Where the side from p to q is (its x) at height y.
  static func crossing(_ p: [Double], _ q: [Double], _ y: Double) -> Double {
    let part: Double = (y - p[1]) / (q[1] - p[1])
    return p[0] + part * (q[0] - p[0])
  }

  static func inside(_ x: Double, _ y: Double, _ poly: [[Double]]) -> Bool {
    var hit = false
    for i in 0..<poly.count {
      let p = poly[i]
      let q = poly[(i + 1) % poly.count]
      if (p[1] <= y) != (q[1] <= y) {
        if crossing(p, q, y) > x { hit = !hit }
      }
    }
    return hit
  }

  /// The floor covered by any of the shapes, each spot counted once. Cut into strips at every corner and crossing;
  /// inside a strip the sides are straight and don't cross, so the width at its middle times its height is exact.
  static func unionArea(_ polys: [[[Double]]]) -> Double {
    var ys: [Double] = []
    var sides: [[Double]] = []
    for poly in polys {
      for i in 0..<poly.count {
        let p = poly[i]
        let q = poly[(i + 1) % poly.count]
        ys.append(p[1])
        sides.append([p[0], p[1], q[0] - p[0], q[1] - p[1]])
      }
    }
    if ys.count < 3 { return 0 }
    for i in 0..<sides.count {
      for j in (i + 1)..<sides.count {
        let a = sides[i]
        let b = sides[j]
        let d: Double = a[2] * b[3] - a[3] * b[2]
        if abs(d) > 0.000000001 {
          let dx: Double = b[0] - a[0]
          let dy: Double = b[1] - a[1]
          let t: Double = (dx * b[3] - dy * b[2]) / d
          let u: Double = (dx * a[3] - dy * a[2]) / d
          if t >= 0 && t <= 1 && u >= 0 && u <= 1 { ys.append(a[1] + t * a[3]) }
        }
      }
    }
    ys.sort { $0 < $1 }
    var total = 0.0
    for i in 0..<(ys.count - 1) {
      let tall = ys[i + 1] - ys[i]
      if tall < 0.000000001 { continue }
      let y = (ys[i + 1] + ys[i]) / 2
      var spans: [[Double]] = []
      for poly in polys {
        var xs: [Double] = []
        for k in 0..<poly.count {
          let p = poly[k]
          let q = poly[(k + 1) % poly.count]
          if (p[1] <= y) != (q[1] <= y) { xs.append(crossing(p, q, y)) }
        }
        xs.sort { $0 < $1 }
        for k in 0..<(xs.count / 2) { spans.append([xs[2 * k], xs[2 * k + 1]]) }
      }
      if spans.count == 0 { continue }
      spans.sort { $0[0] < $1[0] }
      var wide = 0.0
      var from = spans[0][0]
      var to = spans[0][1]
      for s in spans {
        if s[0] > to {
          wide += to - from
          from = s[0]
          to = s[1]
        } else {
          to = max(to, s[1])
        }
      }
      wide += to - from
      total += wide * tall
    }
    return total
  }

  /// The box around some shapes: [left, top, right, bottom], or nothing when they have no corners.
  static func bounds(_ polys: [[[Double]]]) -> [Double] {
    var out: [Double] = []
    for poly in polys {
      for p in poly {
        if out.count == 0 { out = [p[0], p[1], p[0], p[1]] }
        out = [min(out[0], p[0]), min(out[1], p[1]), max(out[2], p[0]), max(out[3], p[1])]
      }
    }
    return out
  }

  /// How much floor two rooms (each one or more shapes) have in common.
  static func overlap(_ a: [[[Double]]], _ b: [[[Double]]]) -> Double {
    // Rooms nowhere near each other are most of the pairs in a house, and this runs on every change he types.
    let m = bounds(a)
    let n = bounds(b)
    if m.count == 0 || n.count == 0 { return 0 }
    if m[2] <= n[0] || n[2] <= m[0] || m[3] <= n[1] || n[3] <= m[1] { return 0 }
    var both = a
    both.append(contentsOf: b)
    return max(0, unionArea(a) + unionArea(b) - unionArea(both))
  }

  /// A room's floor shapes: one, or each part's when it was put together from parts.
  static func shapes(_ r: RoomScan) -> [[[Double]]] {
    let parts = r.partOutlines ?? [r.outline]
    var out: [[[Double]]] = []
    for p in parts { if p.count >= 3 { out.append(p) } }
    return out
  }

  /// On the same floor of the house (upstairs sits right over downstairs seen from above). Two levels he named
  /// differently never are; within one, a step of more than 2.5 ft still splits it (he walked up without New level).
  static func sameLevel(_ a: RoomScan, _ b: RoomScan) -> Bool {
    if a.level != nil && b.level != nil && a.level != b.level { return false }
    if a.floorFt == nil || b.floorFt == nil { return true }
    return abs((a.floorFt ?? 0) - (b.floorFt ?? 0)) <= 2.5
  }

  /// Which way the room lies from a wall at (x, y) running along (dx, dy): a length-1 arrow, or [0, 0] when the floor
  /// shape doesn't say. The two faces of one partition point opposite ways and are both real walls.
  static func facing(_ x: Double, _ y: Double, _ dx: Double, _ dy: Double, _ poly: [[Double]]) -> [Double] {
    let left = inside(x - dy * 0.7, y + dx * 0.7, poly)
    let right = inside(x + dy * 0.7, y - dx * 0.7, poly)
    if left == right { return [0, 0] }
    return left ? [-dy, dx] : [dy, -dx]
  }

  static func middle(_ w: RoomScan.Wall) -> [Double] {
    return [(w.start[0] + w.end[0]) / 2, (w.start[1] + w.end[1]) / 2]
  }

  /// [dx, dy, length] of a wall seen from above.
  static func run(_ w: RoomScan.Wall) -> [Double] {
    let dx = w.end[0] - w.start[0]
    let dy = w.end[1] - w.start[1]
    let len = max(0.000001, (dx * dx + dy * dy).squareRoot())
    return [dx / len, dy / len, len]
  }

  static func wallFacing(_ w: RoomScan.Wall, _ poly: [[Double]]) -> [Double] {
    let d = run(w)
    let m = middle(w)
    return facing(m[0], m[1], d[0], d[1], poly)
  }

  static func dot(_ a: [Double], _ b: [Double]) -> Double {
    return a[0] * b[0] + a[1] * b[1]
  }

  /// How far point p is from `from`, measured along direction d, and off to its side.
  static func along(_ p: [Double], _ from: [Double], _ d: [Double]) -> Double {
    return (p[0] - from[0]) * d[0] + (p[1] - from[1]) * d[1]
  }
  static func across(_ p: [Double], _ from: [Double], _ d: [Double]) -> Double {
    return (p[0] - from[0]) * d[1] - (p[1] - from[1]) * d[0]
  }

  static func distance(_ a: [Double], _ b: [Double]) -> Double {
    let x: Double = a[0] - b[0]
    let y: Double = a[1] - b[1]
    return (x * x + y * y).squareRoot()
  }

  /// How many feet of a's walls run through the middle of b's floor where b saw no wall: more than a little means the
  /// parts don't agree (the phone lost its place, or one of them measured something wrong).
  static func strayWalls(_ a: RoomScan, _ b: RoomScan) -> Double {
    var stray = 0.0
    for w in a.walls {
      let d = run(w)
      let steps = max(1, Int(d[2].rounded()))
      for i in 0..<steps {
        let at: Double = (Double(i) + 0.5) * d[2] / Double(steps)
        let x: Double = w.start[0] + d[0] * at
        let y: Double = w.start[1] + d[1] * at
        let reach = sameWallFt + 0.1
        let ox = d[1] * reach
        let oy = d[0] * reach
        if !inside(x, y, b.outline) { continue }
        if !inside(x - ox, y + oy, b.outline) { continue }
        if !inside(x + ox, y - oy, b.outline) { continue }
        var seen = false
        for v in b.walls {
          let e = run(v)
          let t: Double = max(0, min(e[2], along([x, y], v.start, e)))
          let nx: Double = v.start[0] + e[0] * t
          let ny: Double = v.start[1] + e[1] * t
          if distance([x, y], [nx, ny]) <= sameWallFt { seen = true }
        }
        if !seen { stray += d[2] / Double(steps) }
      }
    }
    return stray
  }

  /// The parts of one room as one room: floor seen twice counted once, a wall seen twice kept once (and made longer
  /// when the next part saw more of it), the same for doors, windows and fixtures. When the parts don't agree the room
  /// says "check this size" instead of giving a number that looks certain.
  static func merge(_ rooms: [RoomScan]) -> RoomScan {
    var out = rooms[0]
    if rooms.count < 2 { return out }
    var unsure = false
    var kept: [RoomScan.Wall] = []
    var faces: [[Double]] = []
    var holes: [RoomScan.Opening] = []
    var holeFaces: [[Double]] = []
    var things: [RoomScan.Thing] = []
    var floors: [[[Double]]] = []
    var separate = 0.0
    var photos: [RoomScan.Photo] = []
    var pieces: [String] = []
    var doubts: [String] = []
    for n in 0..<rooms.count {
      let r = rooms[n]
      floors.append(r.outline)
      separate += abs(signedArea(r.outline))
      if r.walls.count == 0 { unsure = true }
      for p in r.photos ?? [] { photos.append(p) }
      for p in r.pieces ?? [] { pieces.append(p) }
      for d in r.doubts ?? [] { if !doubts.contains(d) { doubts.append(d) } }
      out.ceilingHeightFt = max(out.ceilingHeightFt, r.ceilingHeightFt)
      if r.slopedCeiling == true { out.slopedCeiling = true }

      let before = kept.count
      for w in r.walls {
        let d = run(w)
        let f = wallFacing(w, r.outline)
        // The stretches of this wall (feet from its start) that no earlier part has.
        var left: [[Double]] = [[0, d[2]]]
        for k in 0..<before {
          let v = kept[k]
          if w.curved == true || v.curved == true {
            // A curve is the same one when both its ends are.
            if w.curved == true && v.curved == true {
              let straight: Double = max(distance(w.start, v.start), distance(w.end, v.end))
              let turned: Double = max(distance(w.start, v.end), distance(w.end, v.start))
              let apart: Double = distance(middle(w), middle(v))
              if min(straight, turned) <= 1.5 { left = [] } else if apart < d[2] { unsure = true }
            }
            continue
          }
          let e = run(v)
          let g = faces[k]
          if abs(dot(d, e)) < 0.985 { continue }
          if dot(f, g) < 0 { continue }
          let s: Double = along(v.start, w.start, d)
          let t: Double = along(v.end, w.start, d)
          let lo: Double = max(0, min(s, t))
          let hi: Double = min(d[2], max(s, t))
          if hi <= lo { continue }
          let mid: Double = (lo + hi) / 2
          let there: [Double] = [w.start[0] + d[0] * mid, w.start[1] + d[1] * mid]
          let off: Double = abs(across(there, v.start, e))
          if off > sameWallFt {
            // Side by side, facing the same way and a step apart: most likely one wall that the phone put in two places.
            if off < 3.5 && hi - lo > 2 { unsure = true }
            continue
          }
          if dot(f, f) == 0 || dot(g, g) == 0 { unsure = true }
          if abs(w.heightFt - v.heightFt) > 1 { unsure = true }
          let shaped = w.areaSF != nil || v.areaSF != nil
          if shaped && hi - lo < d[2] - 1 { unsure = true }
          var next: [[Double]] = []
          for a in left {
            if lo > a[0] { next.append([a[0], min(a[1], lo)]) }
            if hi < a[1] { next.append([max(a[0], hi), a[1]]) }
          }
          left = next
        }
        for a in left {
          let long = a[1] - a[0]
          if long < scrapFt && d[2] >= scrapFt { continue }
          let p: [Double] = [w.start[0] + d[0] * a[0], w.start[1] + d[1] * a[0]]
          let q: [Double] = [w.start[0] + d[0] * a[1], w.start[1] + d[1] * a[1]]
          // More of a wall an earlier part has: make that one longer.
          var joined = false
          if w.areaSF == nil && w.curved != true && long < d[2] - 0.01 {
            for k in 0..<before {
              var v = kept[k]
              if joined || v.areaSF != nil || v.curved == true { continue }
              if abs(v.heightFt - w.heightFt) > 0.5 { continue }
              let e = run(v)
              let g = faces[k]
              if abs(dot(d, e)) < 0.985 { continue }
              if dot(f, g) < 0 { continue }
              let pt: Double = along(p, v.start, e)
              let qt: Double = along(q, v.start, e)
              if abs(across(p, v.start, e)) > sameWallFt + 0.5 { continue }
              let fromEnd: Double = min(abs(pt - e[2]), abs(qt - e[2]))
              let fromStart: Double = min(abs(pt), abs(qt))
              if fromEnd <= 0.5 && max(pt, qt) > e[2] {
                let far: Double = max(pt, qt)
                v.end = [round2(v.start[0] + e[0] * far), round2(v.start[1] + e[1] * far)]
                v.lengthFt = round1(v.lengthFt + far - e[2])
                joined = true
              } else if fromStart <= 0.5 && min(pt, qt) < 0 {
                let far: Double = min(pt, qt)
                v.start = [round2(v.start[0] + e[0] * far), round2(v.start[1] + e[1] * far)]
                v.lengthFt = round1(v.lengthFt - far)
                joined = true
              }
              if joined { kept[k] = v }
            }
          }
          if joined { continue }
          var more = w
          if long < d[2] - 0.01 {
            more.start = [round2(p[0]), round2(p[1])]
            more.end = [round2(q[0]), round2(q[1])]
            more.lengthFt = round1(long)
            if w.areaSF != nil { more.areaSF = round1((w.areaSF ?? 0) * long / d[2]) }
          }
          kept.append(more)
          faces.append(f)
        }
      }

      // Doors, windows and openings: each one of an earlier part's matches at most one of this part's.
      let holesBefore = holes.count
      var used: [Int] = []
      var mine: [RoomScan.Opening] = r.doors
      mine.append(contentsOf: r.windows)
      mine.append(contentsOf: r.openings)
      for o in mine {
        let f = facing(o.center[0], o.center[1], o.along[0], o.along[1], r.outline)
        var match = -1
        for k in 0..<holesBefore {
          let h = holes[k]
          let g = holeFaces[k]
          if match >= 0 || used.contains(k) || (o.kind == "window") != (h.kind == "window") { continue }
          if abs(dot(o.along, h.along)) < 0.9 { continue }
          if dot(f, g) < 0 { continue }
          if abs(across(o.center, h.center, h.along)) > sameWallFt { continue }
          if abs(along(o.center, h.center, h.along)) > (o.widthFt + h.widthFt) / 4 { continue }
          match = k
        }
        if match < 0 {
          holes.append(o)
          holeFaces.append(f)
        } else {
          used.append(match)
          if o.widthFt * o.heightFt > holes[match].widthFt * holes[match].heightFt {
            let door = o.kind == "door" || holes[match].kind == "door"
            holes[match] = o
            if door { holes[match].kind = "door" }
          }
        }
      }

      let thingsBefore = things.count
      var usedThings: [Int] = []
      for o in r.objects {
        var match = -1
        for k in 0..<thingsBefore {
          let h = things[k]
          if match >= 0 || usedThings.contains(k) || o.kind != h.kind { continue }
          if o.center == nil || h.center == nil { continue }
          // An upper cabinet over a base one: the same spot seen from above, two things.
          if o.bottomFt != nil && h.bottomFt != nil && abs((o.bottomFt ?? 0) - (h.bottomFt ?? 0)) > 1.5 { continue }
          let big: Double = max(o.widthFt, o.depthFt)
          let other: Double = max(h.widthFt, h.depthFt)
          let near: Double = max(1.5, min(big, other) / 2)
          let apart: Double = distance(o.center ?? [0, 0], h.center ?? [0, 0])
          if apart <= near { match = k }
        }
        if match < 0 {
          things.append(o)
        } else {
          usedThings.append(match)
          if o.widthFt * o.depthFt > things[match].widthFt * things[match].depthFt { things[match] = o }
        }
      }
    }
    for i in 0..<rooms.count {
      for j in 0..<rooms.count {
        if i != j && strayWalls(rooms[i], rooms[j]) > 3 { unsure = true }
      }
    }

    let floor = unionArea(floors)
    var around = 0.0
    var walls = 0.0
    for w in kept {
      around += w.lengthFt
      walls += w.areaSF ?? (w.lengthFt * w.heightFt)
    }
    var gaps = 0.0
    out.doors = []
    out.windows = []
    out.openings = []
    for h in holes {
      gaps += h.widthFt * h.heightFt
      if h.kind == "door" { out.doors.append(h) } else if h.kind == "window" { out.windows.append(h) } else { out.openings.append(h) }
    }
    out.walls = kept
    out.objects = things
    out.floorAreaSF = round1(floor)
    out.ceilingAreaSF = round1(floor)
    out.perimeterLF = round1(around)
    out.wallAreaSF = round1(walls)
    out.netWallAreaSF = round1(max(0, walls - gaps))
    out.outline = []
    out.partOutlines = floors
    out.parts = rooms.count
    out.overlapSF = round1(max(0, separate - floor))
    out.photos = photos.count == 0 ? nil : photos
    out.pieces = pieces.count == 0 ? nil : pieces
    if unsure { doubts.append("The parts of this room didn't line up exactly") }
    out.doubts = doubts.count == 0 ? nil : doubts
    return out
  }

  /// Which of a whole-house scan's parts are one room: `continues[i]` is true when part i carried straight on from the
  /// part before (he hadn't tapped Next room), and their floors really overlap on the same level. Parts that only touch,
  /// or don't meet, stay on their own: nothing was seen twice.
  static func groups(_ rooms: [RoomScan], _ continues: [Bool]) -> [[Int]] {
    var out: [[Int]] = []
    var first = 0
    for i in 0..<rooms.count {
      if !continues[i] { first = out.count }
      var into: [Int] = [i]
      var rest: [[Int]] = []
      for g in 0..<out.count {
        var meets = false
        if g >= first && rooms[i].outline.count >= 3 {
          for j in out[g] {
            if rooms[j].outline.count < 3 || !sameLevel(rooms[i], rooms[j]) { continue }
            if overlap([rooms[i].outline], [rooms[j].outline]) >= sameRoomSF { meets = true }
          }
        }
        if meets {
          var longer = out[g]
          longer.append(contentsOf: into)
          into = longer
        } else {
          rest.append(out[g])
        }
      }
      rest.append(into)
      out = rest
    }
    return out
  }

  /// What to look at before trusting a room's numbers, for every room of a job (none when it's empty).
  static func checks(_ rooms: [RoomScan]) -> [[String]] {
    var out: [[String]] = []
    for i in 0..<rooms.count {
      let r = rooms[i]
      var lines: [String] = []
      if r.checked != true {
        for d in r.doubts ?? [] { lines.append("Check this size. \(d).") }
        for j in 0..<rooms.count {
          let o = rooms[j]
          // Checking one room doesn't speak for the others: they (or one scanned later) still count the same floor.
          if i == j || r.frame == nil || r.frame != o.frame || !sameLevel(r, o) { continue }
          let common = overlap(shapes(r), shapes(o))
          let small = min(r.floorAreaSF, o.floorAreaSF)
          if common >= 15 || (common >= 4 && common >= small / 2) {
            let sf = Int(common.rounded())
            lines.append("Check this size. It overlaps \(o.name) by about \(sf) SF, counted in both.")
          }
        }
      }
      if r.hasSlope && r.ceilingTyped != true { lines.append("Sloped ceiling: the ceiling number is the flat area. The real one is bigger.") }
      out.append(lines)
    }
    return out
  }
}

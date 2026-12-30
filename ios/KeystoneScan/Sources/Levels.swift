import Foundation

/// The levels of a house (basement, main, upper), which rooms can be drawn on one plan, which way to turn it so its
/// walls are straight on the page, and the cabinets and counters worked out from what the scanner saw.
///
/// Kept to plain arithmetic on plain arrays, like Spaces.swift: test/scan-levels.test.ts turns it into JavaScript and
/// runs it. Points are [x, y] in feet, seen from above.
enum Levels {
  static let usual = ["Basement", "Main level", "Upper level"]

  /// Where a level comes in the list: from the bottom up, then his own names, then rooms with none.
  static func rank(_ level: String) -> Int {
    for i in 0..<usual.count {
      if usual[i] == level { return i }
    }
    return level == "" ? 99 : 10
  }

  /// The levels the rooms are on, in order; "" stands for rooms without one.
  static func names(_ rooms: [RoomScan]) -> [String] {
    var out: [String] = []
    for r in 0..<100 {
      for room in rooms {
        let level = room.level ?? ""
        if rank(level) == r && !out.contains(level) { out.append(level) }
      }
    }
    return out
  }

  /// Which rooms go on one plan: scanned on the same visit (so they share positions) and on the same floor. A room
  /// scanned on its own is a plan of one.
  static func plans(_ rooms: [RoomScan]) -> [[Int]] {
    var out: [[Int]] = []
    for i in 0..<rooms.count {
      var at = -1
      for g in 0..<out.count {
        let o = rooms[out[g][0]]
        if at < 0 && rooms[i].frame != nil && rooms[i].frame == o.frame && Spaces.sameLevel(rooms[i], o) { at = g }
      }
      if at >= 0 { out[at].append(i) } else { out.append([i]) }
    }
    return out
  }

  /// A point turned about the scan's zero by an angle (radians).
  static func spin(_ p: [Double], _ angle: Double) -> [Double] {
    return [p[0] * cos(angle) - p[1] * sin(angle), p[0] * sin(angle) + p[1] * cos(angle)]
  }

  /// How far to turn the rooms so most of their walls run straight across or up the page (never more than 45°). The
  /// scan's own directions are wherever the phone pointed when it started.
  static func turn(_ rooms: [RoomScan]) -> Double {
    var c = 0.0
    var s = 0.0
    for r in rooms {
      for w in r.walls {
        if w.curved == true { continue }
        let d = Spaces.run(w)
        let four: Double = atan2(d[1], d[0]) * 4
        c += d[2] * cos(four)
        s += d[2] * sin(four)
      }
    }
    if abs(c) + abs(s) < 0.000001 { return 0 }
    return -atan2(s, c) / 4
  }

  /// How far a point is from a shape's nearest side.
  static func toSide(_ p: [Double], _ poly: [[Double]]) -> Double {
    var best = 1000000.0
    for i in 0..<poly.count {
      let a = poly[i]
      let b = poly[(i + 1) % poly.count]
      let dx: Double = b[0] - a[0]
      let dy: Double = b[1] - a[1]
      let long: Double = max(0.000001, dx * dx + dy * dy)
      let t: Double = max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / long))
      best = min(best, Spaces.distance(p, [a[0] + dx * t, a[1] + dy * t]))
    }
    return best
  }

  /// The roomiest spot inside a floor, for its name: the middle of a square room, the bigger leg of an L.
  static func inner(_ polys: [[[Double]]]) -> [Double] {
    let b = Spaces.bounds(polys)
    if b.count == 0 { return [0, 0] }
    let middle: [Double] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]
    var best = middle
    var room = 0.0
    for poly in polys {
      for i in 0..<19 {
        for j in 0..<19 {
          let x: Double = b[0] + (b[2] - b[0]) * (Double(i) + 1) / 20
          let y: Double = b[1] + (b[3] - b[1]) * (Double(j) + 1) / 20
          if !Spaces.inside(x, y, poly) { continue }
          // A little closer to the middle wins between spots that are as good.
          let free: Double = toSide([x, y], poly) - Spaces.distance([x, y], middle) * 0.02
          if free > room {
            room = free
            best = [x, y]
          }
        }
      }
    }
    if room > 0 { return best }
    // A narrow hall bent round the house can fall between those spots: try just inside each side.
    for poly in polys {
      for i in 0..<poly.count {
        let a = poly[i]
        let b2 = poly[(i + 1) % poly.count]
        let long: Double = max(0.000001, Spaces.distance(a, b2))
        let nx: Double = -(b2[1] - a[1]) / long
        let ny: Double = (b2[0] - a[0]) / long
        for side in [1.0, -1.0] {
          let x: Double = (a[0] + b2[0]) / 2 + nx * side
          let y: Double = (a[1] + b2[1]) / 2 + ny * side
          if !Spaces.inside(x, y, poly) { continue }
          let free: Double = toSide([x, y], poly)
          if free > room {
            room = free
            best = [x, y]
          }
        }
      }
    }
    return best
  }

  // Cabinets and counters. RoomPlan calls every cabinet (and dresser, and bookcase) "storage" and gives its box; how
  // high it hangs tells a base from an upper.

  static let wetKinds = ["sink", "stove", "oven", "dishwasher", "refrigerator", "toilet", "washer dryer"]
  static let wetNames = ["kitchen", "bath", "laundry", "pantry", "powder", "mudroom"]

  /// A room where every "storage" is a cabinet, going by its name.
  static func isWet(_ r: RoomScan) -> Bool {
    let name = r.name.lowercased()
    if name.contains("closet") || name.contains("+") { return false }
    for w in wetNames {
      if name.contains(w) { return true }
    }
    return name == "bar" || name.contains("wet bar") || name.hasSuffix(" bar")
  }

  /// The gap between two boxes seen from above, in feet (0 when they touch).
  static func gap(_ a: [[Double]], _ b: [[Double]]) -> Double {
    if Spaces.overlap([a], [b]) > 0.01 { return 0 }
    var best = 1000000.0
    for p in a { best = min(best, toSide(p, b)) }
    for p in b { best = min(best, toSide(p, a)) }
    return best
  }

  /// Which of a room's things are cabinets. In a kitchen, bath or laundry every "storage" is one. Anywhere else (a
  /// kitchen open to the living room) only those by a sink or appliance, and the ones joined on to them: not the TV
  /// stand across the room.
  static func cabinetThings(_ r: RoomScan) -> [Bool] {
    let all = isWet(r)
    var out: [Bool] = []
    for o in r.objects {
      var yes = false
      if o.kind == "storage" && o.center != nil {
        if all { yes = true }
        for f in r.objects {
          if !yes && wetKinds.contains(f.kind) && f.center != nil && gap(box(o), box(f)) < 5 { yes = true }
        }
      }
      out.append(yes)
    }
    for _ in 0..<r.objects.count {
      for i in 0..<r.objects.count {
        let o = r.objects[i]
        if out[i] || o.kind != "storage" || o.center == nil { continue }
        for j in 0..<r.objects.count {
          if out[j] && gap(box(o), box(r.objects[j])) < 1 { out[i] = true }
        }
      }
    }
    return out
  }

  /// A thing's length along the wall and its depth. (Now and then the scanner has them the other way round; a cabinet
  /// isn't over 3 ft deep.)
  static func size(_ o: RoomScan.Thing) -> [Double] {
    if o.depthFt > o.widthFt && o.depthFt > 3 { return [o.depthFt, o.widthFt] }
    return [o.widthFt, o.depthFt]
  }

  /// A thing's four corners seen from above.
  static func box(_ o: RoomScan.Thing) -> [[Double]] {
    let c = o.center ?? [0, 0]
    let d = o.along ?? [1, 0]
    let w: Double = o.widthFt / 2
    let h: Double = o.depthFt / 2
    let a: [Double] = [c[0] - d[0] * w + d[1] * h, c[1] - d[1] * w - d[0] * h]
    let b: [Double] = [c[0] + d[0] * w + d[1] * h, c[1] + d[1] * w - d[0] * h]
    let e: [Double] = [c[0] + d[0] * w - d[1] * h, c[1] + d[1] * w + d[0] * h]
    let f: [Double] = [c[0] - d[0] * w - d[1] * h, c[1] - d[1] * w + d[0] * h]
    return [a, b, e, f]
  }

  /// Feet along a run of cabinets, less what is counted twice (the corner of an L) and what stands in it (`cut`).
  static func runFeet(_ things: [RoomScan.Thing], _ cut: [[[Double]]]) -> Double {
    // Each one counts for the floor it adds to those before it, so a deep island doesn't blur the rest.
    var feet = 0.0
    var seen = cut
    var before: Double = cut.count == 0 ? 0 : Spaces.unionArea(cut)
    for o in things {
      seen.append(box(o))
      let now: Double = Spaces.unionArea(seen)
      feet += size(o)[0] * (now - before) / max(0.01, o.widthFt * o.depthFt)
      before = now
    }
    return feet
  }

  /// [base LF, upper LF, full-height LF, countertop SF], or nothing when the room has no cabinets the scanner saw (or was
  /// scanned before it kept how high things hang). The counter runs over the base cabinets and a dishwasher, and stops
  /// at a range, a refrigerator and a full-height unit.
  static func cabinets(_ r: RoomScan) -> [Double] {
    let mine = cabinetThings(r)
    var base: [RoomScan.Thing] = []
    var upper: [RoomScan.Thing] = []
    var tall: [RoomScan.Thing] = []
    var stands: [[[Double]]] = []
    var washers: [[[Double]]] = []
    for i in 0..<r.objects.count {
      let o = r.objects[i]
      if o.bottomFt == nil || o.center == nil || o.along == nil { continue }
      let bottom = o.bottomFt ?? 0
      if o.kind == "storage" {
        if !mine[i] { continue }
        if bottom >= 3 {
          upper.append(o)
        } else if bottom + o.heightFt > 5.5 {
          tall.append(o)
        } else {
          base.append(o)
        }
      } else if o.kind == "dishwasher" {
        washers.append(box(o))
      } else if bottom < 1.5 && (o.kind == "stove" || o.kind == "oven" || o.kind == "refrigerator") {
        stands.append(box(o))
      }
    }
    if base.count + upper.count + tall.count == 0 { return [] }
    var cut = stands
    for o in tall { cut.append(box(o)) }
    var top = washers
    for o in base { top.append(box(o)) }
    var inBase = cut
    inBase.append(contentsOf: washers)
    let whole: Double = base.count == 0 ? 0 : Spaces.unionArea(top)
    let taken: Double = base.count == 0 || cut.count == 0 ? 0 : Spaces.overlap(top, cut)
    return [Spaces.round1(runFeet(base, inBase)), Spaces.round1(runFeet(upper, [])), Spaces.round1(runFeet(tall, [])), Spaces.round1(max(0, whole - taken))]
  }
}

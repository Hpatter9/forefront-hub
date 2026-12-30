import Foundation

/// Sizes put right by hand, without scanning again: a wall's length or height, the ceiling height, a door or window.
/// Everything that follows from them (floor, perimeter, wall areas) is worked out again.
///
/// Kept to plain arithmetic on plain arrays, like Spaces.swift, and tested the same way (test/scan-levels.test.ts).
enum Fixes {
  /// The wall areas again from the walls and what's in them.
  static func tally(_ r: RoomScan) -> RoomScan {
    var out = r
    var walls = 0.0
    for w in r.walls { walls += w.areaSF ?? (w.lengthFt * w.heightFt) }
    var gaps = 0.0
    for o in holes(r) { gaps += o.widthFt * o.heightFt }
    out.wallAreaSF = Spaces.round1(walls)
    out.netWallAreaSF = Spaces.round1(max(0, walls - gaps))
    return out
  }

  static func floor(_ polys: [[[Double]]]) -> Double {
    if polys.count == 0 { return 0 }
    return polys.count == 1 ? abs(Spaces.signedArea(polys[0])) : Spaces.unionArea(polys)
  }

  /// Wall i is really this long. The room is stretched (or shortened) that much at the wall's far end, so the wall across
  /// from it and the floor follow.
  static func wallLength(_ r: RoomScan, _ i: Int, _ feet: Double) -> RoomScan {
    var out = r
    let w = r.walls[i]
    if w.curved == true {
      var bent = w
      bent.lengthFt = Spaces.round2(feet)
      bent.typed = true
      if w.areaSF != nil { bent.areaSF = Spaces.round1((w.areaSF ?? 0) * feet / max(0.1, w.lengthFt)) }
      out.walls[i] = bent
      out.perimeterLF = Spaces.round1(r.perimeterLF + feet - w.lengthFt)
      return tally(out)
    }
    let d = Spaces.run(w)
    let more: Double = feet - w.lengthFt
    // Everything level with the wall's far end, or past it, moves. The parts of a big room can be a foot out of line.
    let near: Double = r.partOutlines == nil ? 0.75 : 1.1
    let edge: Double = d[2] - min(near, d[2] / 2)
    var around = r.perimeterLF
    for k in 0..<r.walls.count {
      let old = r.walls[k]
      var v = old
      v.start = moved(old.start, w.start, d, edge, more)
      v.end = moved(old.end, w.start, d, edge, more)
      if old.curved != true {
        let grew: Double = Spaces.run(v)[2] - Spaces.run(old)[2]
        if k == i {
          v.lengthFt = Spaces.round2(feet)
          v.typed = true
        } else if abs(grew) > 0.005 && old.typed != true {
          v.lengthFt = Spaces.round2(max(0.1, old.lengthFt + grew))
        }
        if old.areaSF != nil { v.areaSF = Spaces.round1((old.areaSF ?? 0) * v.lengthFt / max(0.1, old.lengthFt)) }
        around += v.lengthFt - old.lengthFt
      }
      out.walls[k] = v
    }
    let before = floor(Spaces.shapes(r))
    var ring: [[Double]] = []
    for p in r.outline { ring.append(moved(p, w.start, d, edge, more)) }
    out.outline = ring
    if r.partOutlines != nil {
      var parts: [[[Double]]] = []
      for poly in r.partOutlines ?? [] {
        var part: [[Double]] = []
        for p in poly { part.append(moved(p, w.start, d, edge, more)) }
        parts.append(part)
      }
      out.partOutlines = parts
    }
    let gained: Double = floor(Spaces.shapes(out)) - before
    out.floorAreaSF = Spaces.round1(max(0, r.floorAreaSF + gained))
    if r.ceilingTyped != true { out.ceilingAreaSF = Spaces.round1(max(0, r.ceilingAreaSF + gained)) }
    out.perimeterLF = Spaces.round1(around)
    var list: [RoomScan.Opening] = []
    for o in holes(r) {
      var h = o
      h.center = moved(o.center, w.start, d, edge, more)
      list.append(h)
    }
    out = withHoles(out, list)
    var things: [RoomScan.Thing] = []
    for o in r.objects {
      var t = o
      if o.center != nil {
        // A cabinet or tub against that wall goes with it; one that fills the whole wall stays where it starts.
        let c = o.center ?? [0, 0]
        let a = o.along ?? [1, 0]
        let reach: Double = abs(Spaces.dot(a, d)) * o.widthFt / 2 + abs(a[0] * d[1] - a[1] * d[0]) * o.depthFt / 2
        let at: Double = Spaces.along(c, w.start, d)
        if at + reach >= edge && at - reach >= 0.75 { t.center = [Spaces.round2(c[0] + d[0] * more), Spaces.round2(c[1] + d[1] * more)] }
      }
      things.append(t)
    }
    out.objects = things
    return out
  }

  static func moved(_ p: [Double], _ from: [Double], _ d: [Double], _ edge: Double, _ more: Double) -> [Double] {
    if p.count < 2 { return p }
    // Far from the wall a corner of a slightly crooked room falls a little short.
    let slack: Double = max(0, 0.08 * abs(Spaces.across(p, from, d)) - 0.75)
    if Spaces.along(p, from, d) < edge - slack { return p }
    return [Spaces.round2(p[0] + d[0] * more), Spaces.round2(p[1] + d[1] * more)]
  }

  /// Only wall i is this tall. A sloped top keeps its shape.
  static func wallHeight(_ r: RoomScan, _ i: Int, _ feet: Double) -> RoomScan {
    var out = r
    var w = r.walls[i]
    if w.areaSF != nil { w.areaSF = Spaces.round1(max(0, (w.areaSF ?? 0) + w.lengthFt * (feet - w.heightFt))) }
    w.heightFt = Spaces.round2(feet)
    out.walls[i] = w
    var top = 0.0
    for v in out.walls { top = max(top, v.heightFt) }
    out.ceilingHeightFt = top
    return tally(out)
  }

  /// The ceiling is this high. In a flat room every wall gets it; under a slope (the height is the highest point) every
  /// wall goes up or down by the same amount, so the slope stays.
  static func ceiling(_ r: RoomScan, _ feet: Double) -> RoomScan {
    var out = r
    var sloped = false
    for w in r.walls { if w.areaSF != nil { sloped = true } }
    let more: Double = feet - r.ceilingHeightFt
    for k in 0..<r.walls.count {
      var w = r.walls[k]
      if sloped {
        w.heightFt = Spaces.round2(max(0, w.heightFt + more))
        if w.areaSF != nil { w.areaSF = Spaces.round1(max(0, (w.areaSF ?? 0) + w.lengthFt * more)) }
      } else {
        w.heightFt = Spaces.round2(feet)
      }
      out.walls[k] = w
    }
    out.ceilingHeightFt = Spaces.round2(feet)
    return tally(out)
  }

  /// Doors, then windows, then openings, as one list.
  static func holes(_ r: RoomScan) -> [RoomScan.Opening] {
    var out: [RoomScan.Opening] = r.doors
    out.append(contentsOf: r.windows)
    out.append(contentsOf: r.openings)
    return out
  }

  static func withHoles(_ r: RoomScan, _ list: [RoomScan.Opening]) -> RoomScan {
    var out = r
    out.doors = []
    out.windows = []
    out.openings = []
    for o in list {
      if o.kind == "door" { out.doors.append(o) } else if o.kind == "window" { out.windows.append(o) } else { out.openings.append(o) }
    }
    return tally(out)
  }

  /// Number i of that list is really a `kind` this wide and tall.
  static func hole(_ r: RoomScan, _ i: Int, _ kind: String, _ wide: Double, _ tall: Double) -> RoomScan {
    var list = holes(r)
    var o = list[i]
    o.kind = kind
    o.widthFt = Spaces.round2(wide)
    o.heightFt = Spaces.round2(tall)
    list[i] = o
    return withHoles(r, list)
  }

  static func dropHole(_ r: RoomScan, _ i: Int) -> RoomScan {
    var list: [RoomScan.Opening] = []
    let all = holes(r)
    for k in 0..<all.count {
      if k != i { list.append(all[k]) }
    }
    return withHoles(r, list)
  }

  /// One the scanner missed, in the middle of wall `at`.
  static func addHole(_ r: RoomScan, _ at: Int, _ kind: String, _ wide: Double, _ tall: Double) -> RoomScan {
    let w = r.walls[at]
    let d = Spaces.run(w)
    var list = holes(r)
    list.append(RoomScan.Opening(kind: kind, widthFt: Spaces.round2(wide), heightFt: Spaces.round2(tall), center: Spaces.middle(w), along: [d[0], d[1]]))
    return withHoles(r, list)
  }
}

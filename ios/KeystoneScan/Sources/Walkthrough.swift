import PDFKit
import SwiftUI
import UIKit

/// The photo walkthrough: for someone who hasn't been to the job. Each room's sketch with the photos taken during the
/// scan as numbered pins where Hunter stood, a cone showing which way the camera faced, and a dotted line for the
/// path he walked. In the PDF every pin is a link to its photo, and each photo page shows a small sketch with that
/// spot marked, plus Back / Next / Room links, so anyone can click through the house. Sent to Homebase with the scan.
enum Walkthrough {
  /// A room's sketch with its photo pins, and where each pin sits on the image (nil when the photo has no spot).
  static func plan(_ room: RoomScan) -> (image: UIImage, pins: [CGPoint?]) {
    let size = CGSize(width: 1000, height: 1000)
    var pins: [CGPoint?] = (room.photos ?? []).map { _ in nil }
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let image = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
      let g = ctx.cgContext
      UIColor.white.setFill(); g.fill(CGRect(origin: .zero, size: size))
      let box = CGRect(origin: .zero, size: size).insetBy(dx: 30, dy: 30)
      guard let at = FloorPlan.draw(room, in: box, g) else { return }
      let photos = room.photos ?? []
      pins = photos.map { p in
        guard let x = p.x, let z = p.z else { return nil }
        let q = at(x, z)
        return CGPoint(x: min(box.maxX - 20, max(box.minX + 20, q.x)), y: min(box.maxY - 20, max(box.minY + 20, q.y)))
      }
      // The path walked, in the order the photos were taken.
      let placed = pins.compactMap { $0 }
      if placed.count > 1 {
        g.setStrokeColor(UIColor(red: 0.85, green: 0.35, blue: 0.1, alpha: 0.45).cgColor)
        g.setLineWidth(3); g.setLineDash(phase: 0, lengths: [8, 8])
        g.move(to: placed[0]); for q in placed.dropFirst() { g.addLine(to: q) }
        g.strokePath(); g.setLineDash(phase: 0, lengths: [])
      }
      for (i, q) in pins.enumerated() {
        guard let q else { continue }
        // Which way the camera faced: heading 0 is "up the page" (the scan's -z), turning clockwise.
        if let h = photos[i].heading {
          let a = CGFloat(h) * .pi / 180
          let dir = CGPoint(x: sin(a), y: -cos(a))
          let spread: CGFloat = 0.45, len: CGFloat = 60
          func rot(_ v: CGPoint, _ t: CGFloat) -> CGPoint { CGPoint(x: v.x * cos(t) - v.y * sin(t), y: v.x * sin(t) + v.y * cos(t)) }
          let l = rot(dir, -spread), r = rot(dir, spread)
          g.move(to: q)
          g.addLine(to: CGPoint(x: q.x + l.x * len, y: q.y + l.y * len))
          g.addLine(to: CGPoint(x: q.x + r.x * len, y: q.y + r.y * len))
          g.closePath()
          g.setFillColor(UIColor(red: 1, green: 0.55, blue: 0.2, alpha: 0.35).cgColor); g.fillPath()
        }
        let important = photos[i].important == true
        // What he marked as important: a red diamond where the thing is, tied to the photo's pin.
        if important, let mx = photos[i].markX, let mz = photos[i].markZ {
          let raw = at(mx, mz)
          let m = CGPoint(x: min(box.maxX - 12, max(box.minX + 12, raw.x)), y: min(box.maxY - 12, max(box.minY + 12, raw.y)))
          let red = UIColor(red: 0.85, green: 0.1, blue: 0.1, alpha: 1)
          g.setStrokeColor(red.cgColor); g.setLineWidth(2.5)
          g.move(to: q); g.addLine(to: m); g.strokePath()
          g.move(to: CGPoint(x: m.x, y: m.y - 13)); g.addLine(to: CGPoint(x: m.x + 13, y: m.y))
          g.addLine(to: CGPoint(x: m.x, y: m.y + 13)); g.addLine(to: CGPoint(x: m.x - 13, y: m.y)); g.closePath()
          g.setFillColor(red.cgColor); g.fillPath()
        }
        pin(g, at: q, number: i + 1, radius: 17, color: important ? UIColor(red: 0.85, green: 0.1, blue: 0.1, alpha: 1) : UIColor(red: 0.05, green: 0.25, blue: 0.55, alpha: 1))
      }
    }
    return (image, pins)
  }

  static func pin(_ g: CGContext, at q: CGPoint, number: Int, radius: CGFloat, color: UIColor) {
    let r = CGRect(x: q.x - radius, y: q.y - radius, width: radius * 2, height: radius * 2)
    g.setFillColor(color.cgColor); g.fillEllipse(in: r)
    g.setStrokeColor(UIColor.white.cgColor); g.setLineWidth(2.5); g.strokeEllipse(in: r)
    let t = "\(number)" as NSString
    let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.boldSystemFont(ofSize: radius * (number > 9 ? 0.9 : 1.1)), .foregroundColor: UIColor.white]
    let s = t.size(withAttributes: attrs)
    t.draw(at: CGPoint(x: q.x - s.width / 2, y: q.y - s.height / 2), withAttributes: attrs)
  }

  /// A photo, shrunk for the PDF (it stays sharp enough on a screen and keeps the file a sensible size).
  private static func shrunk(_ url: URL?) -> UIImage? {
    guard let url, let img = UIImage(contentsOfFile: url.path) else { return nil }
    let maxSide: CGFloat = 1400
    let k = min(1, maxSide / max(img.size.width, img.size.height))
    let size = CGSize(width: (img.size.width * k).rounded(), height: (img.size.height * k).rounded())
    let format = UIGraphicsImageRendererFormat(); format.scale = 1
    let small = UIGraphicsImageRenderer(size: size, format: format).image { _ in img.draw(in: CGRect(origin: .zero, size: size)) }
    return small.jpegData(compressionQuality: 0.7).flatMap(UIImage.init(data:))
  }

  private static func fit(_ size: CGSize, in r: CGRect) -> CGRect {
    let k = min(r.width / max(1, size.width), r.height / max(1, size.height))
    let w = size.width * k, h = size.height * k
    return CGRect(x: r.midX - w / 2, y: r.midY - h / 2, width: w, height: h)
  }

  /// A long text in pieces of about eight lines (split between words, and at his own line breaks), so it can run
  /// over onto the next page.
  private static func chunks(_ s: String) -> [String] {
    var out: [String] = []
    for part in s.components(separatedBy: "\n") {
      var now = ""
      for word in part.components(separatedBy: " ") {
        if now.count + word.count > 800 { out.append(now); now = "" }
        now += (now.isEmpty ? "" : " ") + word
      }
      if !now.isEmpty { out.append(now) }
    }
    return out
  }

  /// Whether there's anything to walk through.
  static func has(_ scan: JobScan) -> Bool { scan.rooms.contains { !($0.photos ?? []).isEmpty } }

  /// The whole walkthrough as a PDF (landscape letter pages).
  static func pdf(_ scan: JobScan, photoURL: (RoomScan.Photo) -> URL?) -> Data {
    let page = CGRect(x: 0, y: 0, width: 792, height: 612)
    let ink = UIColor(white: 0.1, alpha: 1), muted = UIColor(white: 0.4, alpha: 1)
    let link = UIColor(red: 0.05, green: 0.35, blue: 0.75, alpha: 1)
    let red = UIColor(red: 0.85, green: 0.2, blue: 0.1, alpha: 1)
    func text(_ s: String, _ at: CGPoint, _ size: CGFloat, bold: Bool = false, color: UIColor = ink, width: CGFloat = 700) -> CGRect {
      let attrs: [NSAttributedString.Key: Any] = [.font: bold ? UIFont.boldSystemFont(ofSize: size) : UIFont.systemFont(ofSize: size), .foregroundColor: color]
      let r = (s as NSString).boundingRect(with: CGSize(width: width, height: 400), options: .usesLineFragmentOrigin, attributes: attrs, context: nil)
      (s as NSString).draw(with: CGRect(origin: at, size: CGSize(width: width, height: r.height + 2)), options: .usesLineFragmentOrigin, attributes: attrs, context: nil)
      return CGRect(origin: at, size: r.size)
    }
    let title = scan.jobNumber > 0 ? "#\(scan.jobNumber) \(scan.jobName)" : scan.jobName
    // Every room is in the document (it's the measurements and sketch for the office and mitigation, too); rooms
    // with photos also get their walkthrough pages.
    // Level by level, each room with its closets after it, every sketch turned the way its level's plan is.
    var ordered: [RoomScan] = []
    var plans: [(level: String, rooms: [RoomScan])] = []
    for level in scan.levels {
      let on = scan.on(level)
      var turned: [UUID: RoomScan] = [:]
      for group in FloorPlan.groups(on.rooms) {
        for r in group { turned[r.id] = r }
        if group.count > 1 { plans.append((level: level, rooms: group)) }
      }
      ordered += on.listed.map { turned[$0.id] ?? $0 }
    }
    let rooms = Array(ordered.enumerated())
    let units = UserDefaults.standard.string(forKey: "units") ?? "ftin"
    let time = DateFormatter(); time.dateStyle = .medium; time.timeStyle = .short

    return UIGraphicsPDFRenderer(bounds: page).pdfData { ctx in
      // Cover: the job, and each room (a link to its sketch).
      ctx.beginPage()
      ctx.addDestination(withName: "cover", at: CGPoint(x: 0, y: 0))
      _ = text("Scope walk", CGPoint(x: 48, y: 40), 30, bold: true)
      _ = text([title, scan.address].filter { !$0.isEmpty }.joined(separator: " · "), CGPoint(x: 48, y: 80), 16, color: muted)
      let walkedOn = scan.rooms.map(\.scannedAt).min().map { DateFormatter.localizedString(from: $0, dateStyle: .long, timeStyle: .none) } ?? ""
      _ = text("Sketch, measurements and photos from the walk\(walkedOn.isEmpty ? "" : " on \(walkedOn)"). Measured with Keystone (iPhone LiDAR). Tap a room for its sketch and sizes; on a sketch, tap a numbered dot to see the photo taken there (the orange cone is the way the camera faced).", CGPoint(x: 48, y: 106), 12, color: muted)
      _ = text("Whole job: \(scan.rooms.count) room\(scan.rooms.count == 1 ? "" : "s") · floor \(Fmt.sf(scan.floorSF)) · walls \(Fmt.sf(scan.wallsNetSF)) net · ceiling \(Fmt.sf(scan.ceilingSF)) · baseboard \(Fmt.lf(scan.baseboardLF))", CGPoint(x: 48, y: 152), 14, bold: true)
      let cols: [(String, CGFloat)] = [("Room", 48), ("Floor", 270), ("Walls (net)", 350), ("Ceiling", 450), ("Perimeter", 530), ("Height", 620), ("Photos", 700)]
      var y: CGFloat = 184
      func heads() {
        for (h, x) in cols { _ = text(h, CGPoint(x: x, y: y), 11, bold: true, color: muted, width: 200) }
        y += 20
      }
      if let names = scan.roomsToCheck {
        let warn = text("Check before using the totals: \(names)", CGPoint(x: 48, y: y - 8), 12, bold: true, color: red, width: 700)
        y = warn.maxY + 8
      }
      heads()
      var level: String?
      for (ri, r) in rooms {
        let name = r.name + (scan.parent(of: r).map { " (part of \($0.name))" } ?? "")
        // Each level's rooms under its name and totals.
        if scan.hasLevels, level != (r.level ?? "") {
          level = r.level ?? ""
          let on = scan.on(level ?? "")
          if y > 540 { ctx.beginPage(); _ = text("Scope walk, rooms continued", CGPoint(x: 48, y: 40), 20, bold: true); y = 80; heads() }
          y += 6
          _ = text("\(JobScan.levelTitle(level ?? "")): floor \(Fmt.sf(on.floorSF)) · walls \(Fmt.sf(on.wallsNetSF)) net · ceiling \(Fmt.sf(on.ceilingSF)) · baseboard \(Fmt.lf(on.baseboardLF))", CGPoint(x: 48, y: y), 13, bold: true)
          y += 22
        }
        let nameHeight = (name as NSString).boundingRect(with: CGSize(width: 215, height: 400), options: .usesLineFragmentOrigin, attributes: [.font: UIFont.systemFont(ofSize: 14)], context: nil).height
        let rowHeight = max(22, nameHeight + 5)
        // A big house carries on over the page.
        if y + rowHeight > 590 {
          ctx.beginPage()
          _ = text("Scope walk, rooms continued", CGPoint(x: 48, y: 40), 20, bold: true)
          y = 80
          heads()
        }
        _ = text(name, CGPoint(x: 48, y: y), 14, color: link, width: 215)
        ctx.setDestinationWithName("room\(ri)", for: CGRect(x: 48, y: y, width: 700, height: rowHeight - 4))
        let n = r.photos?.count ?? 0
        let mark = (r.check ?? []).isEmpty ? "" : " *"
        let cells = [Fmt.sf(r.floorAreaSF) + mark, Fmt.sf(r.netWallAreaSF), Fmt.sf(r.ceilingAreaSF), Fmt.lf(r.perimeterLF), Fmt.len(r.ceilingHeightFt, units), n > 0 ? "\(n)" : ""]
        for (i, c) in cells.enumerated() { _ = text(c, CGPoint(x: cols[i + 1].1, y: y), 13, width: 90) }
        y += rowHeight
      }

      // A page for each plan: the level's rooms in their places. Tap a room for its own page.
      for (level, group) in plans {
        ctx.beginPage()
        _ = text(level.isEmpty ? "Floor plan" : level, CGPoint(x: 36, y: 24), 22, bold: true, width: 560)
        ctx.setDestinationWithName("cover", for: text("‹ All rooms", CGPoint(x: 640, y: 30), 13, color: link, width: 130))
        _ = text("Drawn to scale on a 1-foot grid. Tap a room for its sizes.", CGPoint(x: 36, y: 54), 12, color: muted)
        let wide: CGFloat = 1800, size = CGSize(width: wide, height: FloorPlan.planSize(group, width: wide, most: 1300).height)
        let format = UIGraphicsImageRendererFormat(); format.scale = 1
        var names: [UUID: CGRect] = [:]
        let picture = UIGraphicsImageRenderer(size: size, format: format).image { c in
          UIColor.white.setFill(); c.cgContext.fill(CGRect(origin: .zero, size: size))
          names = FloorPlan.drawPlan(group, in: CGRect(origin: .zero, size: size), c.cgContext)
        }
        let area = fit(size, in: CGRect(x: 30, y: 74, width: 732, height: 526)), k = area.width / size.width
        picture.draw(in: area)
        for (ri, r) in rooms {
          guard let n = names[r.id] else { continue }
          ctx.setDestinationWithName("room\(ri)", for: CGRect(x: area.minX + n.minX * k, y: area.minY + n.minY * k, width: n.width * k, height: n.height * k).insetBy(dx: -8, dy: -8))
        }
      }

      for (idx, item) in rooms.enumerated() {
        let (ri, room) = item
        let photos = room.photos ?? []
        let (planImage, pins) = plan(room)
        // The room's sketch with the pins.
        ctx.beginPage()
        ctx.addDestination(withName: "room\(ri)", at: CGPoint(x: 0, y: 0))
        _ = text(room.name + (room.level.map { " · \($0)" } ?? ""), CGPoint(x: 36, y: 24), 22, bold: true, width: 590)
        let starred = photos.filter { $0.important == true }.count
        _ = text(photos.isEmpty ? "Sketch and measurements" : "\(photos.count) photo\(photos.count == 1 ? "" : "s") · tap a dot to see it\(starred > 0 ? " · red = marked important (\(starred))" : "")", CGPoint(x: 36, y: 54), 12, color: muted, width: 300)
        let back = text("‹ All rooms", CGPoint(x: 640, y: 30), 13, color: link, width: 130)
        ctx.setDestinationWithName("cover", for: back)
        let area = fit(planImage.size, in: CGRect(x: 30, y: 78, width: 500, height: 520))
        // The room's sizes beside its sketch.
        // What doesn't fit there goes on a page of its own after it, so nothing (his notes above all) is left off.
        var my: CGFloat = 84
        var over: [(text: String, bold: Bool)] = []
        func fits(_ s: String, _ size: CGFloat, _ width: CGFloat) -> Bool {
          let h = (s as NSString).boundingRect(with: CGSize(width: width, height: 5000), options: .usesLineFragmentOrigin, attributes: [.font: UIFont.boldSystemFont(ofSize: size)], context: nil).height
          return over.isEmpty && my + h <= 596
        }
        func line(_ label: String, _ value: String) {
          guard fits(value, 11, 130) else { over.append((text: "\(label): \(value)", bold: false)); return }
          _ = text(label, CGPoint(x: 548, y: my), 11, color: muted, width: 90)
          my += max(16, text(value, CGPoint(x: 640, y: my), 11, bold: true, width: 130).height + 4)
        }
        // A heading waits for its first line, so the two stay on the same page.
        var heading: String?
        func head(_ s: String) { heading = s }
        func note(_ s: String, _ color: UIColor = ink) {
          if let h = heading {
            heading = nil
            my += 26
            if fits(s, 11, 222) { _ = text(h, CGPoint(x: 548, y: my - 18), 12, bold: true, width: 220) } else { my -= 26; over.append((text: h, bold: true)) }
          }
          guard fits(s, 11, 222) else { over.append((text: s, bold: false)); return }
          my += text(s, CGPoint(x: 548, y: my), 11, color: color, width: 222).height + 4
        }
        for c in room.check ?? [] { note(c, red) }
        if let n = room.parts, n > 1 { note(room.partsLine(n), muted) }
        line("Floor", Fmt.sf(room.floorAreaSF))
        line("Ceiling height", Fmt.len(room.ceilingHeightFt, units))
        line("Walls", "\(Fmt.sf(room.netWallAreaSF)) net, \(Fmt.sf(room.wallAreaSF)) gross")
        line("Ceiling", Fmt.sf(room.ceilingAreaSF))
        line("Perimeter", Fmt.lf(room.perimeterLF))
        line("Baseboard", Fmt.lf(room.baseboardLF))
        line("Walls + ceiling", Fmt.sf(room.drywallSF))
        let closets = scan.closets(of: room)
        if !closets.isEmpty { head("With \(closets.map(\.name).joined(separator: ", "))"); note(room.withClosets(closets)) }
        if let c = room.cabinets { head("Cabinets"); note(c.line) }
        if let f = room.fixed, !f.isEmpty { head("Put right by hand"); note(f.joined(separator: "; ")) }
        if !room.walls.isEmpty {
          head("Walls")
          note(room.walls.enumerated().map { "\($0.offset + 1): \(Fmt.len($0.element.lengthFt, units))\($0.element.curved == true ? " curved" : "")" }.joined(separator: "   "))
        }
        let holes = room.doors + room.windows + room.openings
        if !holes.isEmpty {
          head("Doors, windows, openings")
          for o in holes { note("\(o.kind.capitalized) \(Fmt.len(o.widthFt, units)) × \(Fmt.len(o.heightFt, units))\(room.wallNumber(of: o).map { " · wall \($0)" } ?? "")") }
        }
        if !room.objects.isEmpty {
          head("Fixtures")
          note(room.objects.map { o in o.steps.map { "\(o.kind) (about \($0) steps)" } ?? o.kind }.joined(separator: ", "))
        }
        if let extras = room.extras, !extras.isEmpty {
          head("Stairs, railings, other")
          for x in extras { note(x.line(units)) }
        }
        if let n = room.notes, !n.isEmpty { head("Notes"); note(n) }
        planImage.draw(in: area)
        let k = area.width / planImage.size.width
        for (i, q) in pins.enumerated() {
          guard let q else { continue }
          ctx.setDestinationWithName("p\(ri)-\(i)", for: CGRect(x: area.minX + q.x * k - 14, y: area.minY + q.y * k - 14, width: 28, height: 28))
        }

        if !over.isEmpty {
          var oy: CGFloat = 600 // starts a page for the first line
          for item in over {
            for bit in chunks(item.text) {
              let h = (bit as NSString).boundingRect(with: CGSize(width: 700, height: 5000), options: .usesLineFragmentOrigin, attributes: [.font: item.bold ? UIFont.boldSystemFont(ofSize: 13) : UIFont.systemFont(ofSize: 13)], context: nil).height
              if oy + h > 590 {
                ctx.beginPage()
                _ = text("\(room.name), continued", CGPoint(x: 36, y: 24), 22, bold: true, width: 560)
                let up = text("Room sketch", CGPoint(x: 640, y: 30), 13, color: link, width: 130)
                ctx.setDestinationWithName("room\(ri)", for: up)
                oy = 70
              }
              if item.bold { oy += 8 }
              oy += text(bit, CGPoint(x: 36, y: oy), 13, bold: item.bold, width: 700).height + 5
            }
          }
        }

        // A page for each photo.
        for (i, p) in photos.enumerated() {
          autoreleasepool {
            ctx.beginPage()
            ctx.addDestination(withName: "p\(ri)-\(i)", at: CGPoint(x: 0, y: 0))
            let photoBox = CGRect(x: 24, y: 24, width: 540, height: 564)
            if let img = shrunk(photoURL(p)) {
              img.draw(in: fit(img.size, in: photoBox))
            } else {
              _ = text("(This photo isn't on the phone any more.)", CGPoint(x: 40, y: 280), 14, color: muted, width: 500)
            }
            let x: CGFloat = 584
            _ = text(room.name, CGPoint(x: x, y: 28), 20, bold: true, width: 190)
            _ = text("Photo \(i + 1) of \(photos.count)", CGPoint(x: x, y: 58), 13, color: muted, width: 190)
            _ = text(time.string(from: p.takenAt) + (p.important == true ? "" : p.byHand == true ? " · close-up" : ""), CGPoint(x: x, y: 78), 11, color: muted, width: 190)
            if p.important == true { _ = text("★ Marked important", CGPoint(x: x, y: 290), 13, bold: true, color: red, width: 190) }
            // The small sketch with this spot marked.
            let mini = CGRect(x: x, y: 104, width: 184, height: 184)
            planImage.draw(in: mini)
            if let q = pins[i] {
              let mk = mini.width / planImage.size.width
              pin(ctx.cgContext, at: CGPoint(x: mini.minX + q.x * mk, y: mini.minY + q.y * mk), number: i + 1, radius: 9, color: red)
            }
            let roomLink = text("Room sketch", CGPoint(x: x, y: 314), 14, color: link, width: 190)
            ctx.setDestinationWithName("room\(ri)", for: roomLink)
            if i > 0 {
              let b = text("‹ Back", CGPoint(x: x, y: 560), 16, bold: true, color: link, width: 80)
              ctx.setDestinationWithName("p\(ri)-\(i - 1)", for: b)
            }
            let nextName: String? = i + 1 < photos.count ? "p\(ri)-\(i + 1)" : (idx + 1 < rooms.count ? "room\(rooms[idx + 1].offset)" : nil)
            if let nextName {
              let nlabel = i + 1 < photos.count ? "Next ›" : "Next room ›"
              let nx = text(nlabel, CGPoint(x: x + 86, y: 560), 16, bold: true, color: link, width: 110)
              ctx.setDestinationWithName(nextName, for: nx)
            }
          }
        }
      }
    }
  }
}

/// The walkthrough PDF on the phone: links work (tap a dot, Back, Next), pinch to zoom, share.
struct WalkthroughViewer: View {
  let data: Data
  let title: String
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 12) {
      HStack(spacing: 12) {
        Text(title).font(.system(size: 22, weight: .semibold)).foregroundStyle(K.ink).lineLimit(1).minimumScaleFactor(0.7)
        Spacer()
        ShareLink(item: WalkthroughFile(data: data, name: title), preview: SharePreview(title)) { KRoundLabel(icon: "square.and.arrow.up") }
        KRound(icon: "xmark") { dismiss() }
      }
      PDFBox(data: data)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
      Text("Tap a numbered dot to see that photo. Each photo page has Back, Next and the room's sketch.").font(.system(size: 15)).foregroundStyle(K.muted)
    }
    .padding(.horizontal, 18).padding(.vertical, 12)
    .background(K.bg.ignoresSafeArea())
    .preferredColorScheme(.dark)
  }
}

struct WalkthroughFile: Transferable {
  let data: Data
  let name: String
  static var transferRepresentation: some TransferRepresentation {
    DataRepresentation(exportedContentType: .pdf) { $0.data }.suggestedFileName { "\($0.name).pdf" }
  }
}

struct PDFBox: UIViewRepresentable {
  let data: Data
  func makeUIView(context: Context) -> PDFView {
    let v = PDFView()
    v.autoScales = true
    v.displayMode = .singlePageContinuous
    v.backgroundColor = .black
    v.document = PDFDocument(data: data)
    return v
  }
  func updateUIView(_ v: PDFView, context: Context) {}
}

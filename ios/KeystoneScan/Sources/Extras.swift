import ARKit
import SceneKit
import SwiftUI

/// Adding what RoomPlan can't see to a room: stairs, a railing (its length, measured with the camera if you like, and
/// how many balusters), or anything else worth a length or a count. Saved on the room as an Extra.
struct ExtraForm: View {
  @Environment(\.dismiss) private var dismiss
  @AppStorage("units") private var units = "ftin"
  let extra: RoomScan.Extra
  let isNew: Bool
  /// The saved item, or nil when it's removed.
  let done: (RoomScan.Extra?) -> Void

  @State private var what = ""
  @State private var length = ""
  @State private var width = ""
  @State private var height = ""
  @State private var count = ""
  @State private var note = ""
  @State private var measuring = false

  private var title: String { extra.kind == "stairs" ? "Stairs" : extra.kind == "railing" ? "Railing" : "Something else" }

  var body: some View {
    KScreen(title: title, subtitle: "Feet in decimals: 3' 6\" is 3.5", leadingIcon: "xmark", leading: { dismiss() }) {
      if extra.kind == "other" { KField(label: "What is it", placeholder: "e.g. half wall, built-in shelf, niche", text: $what) }
      if extra.kind == "stairs" {
        KField(label: "How many steps", placeholder: "13", text: $count)
        KField(label: "Width (ft)", placeholder: "3", text: $width)
        KField(label: "Total rise, floor to floor (ft, optional)", placeholder: "9", text: $height)
      } else {
        KField(label: extra.kind == "railing" ? "Length along the railing (ft)" : "Length (ft, optional)", placeholder: "12.5", text: $length)
        KButton(title: "Measure with the camera", icon: "ruler", kind: .line) { measuring = true }
        KField(label: extra.kind == "railing" ? "How many balusters" : "How many (optional)", placeholder: extra.kind == "railing" ? "32" : "1", text: $count)
        KField(label: extra.kind == "railing" ? "Height (ft, optional)" : "Height (ft, optional)", placeholder: "3", text: $height)
      }
      KField(label: "Notes", placeholder: extra.kind == "stairs" ? "Carpet, oak treads, open one side…" : extra.kind == "railing" ? "Wood, iron balusters, newel posts…" : "Anything to know", text: $note, multiline: true)
      KButton(title: "Save", icon: "checkmark", kind: .primary) { done(saved()); dismiss() }
      if !isNew { KButton(title: "Remove", icon: "trash", kind: .danger) { done(nil); dismiss() } }
    }
    .onAppear {
      what = extra.kind == "other" ? (extra.note ?? "") : ""
      length = extra.lengthFt.map { String(format: "%.1f", $0) } ?? ""
      width = extra.widthFt.map { String(format: "%.1f", $0) } ?? ""
      height = extra.heightFt.map { String(format: "%.1f", $0) } ?? ""
      count = extra.count.map(String.init) ?? ""
      note = extra.kind == "other" ? "" : (extra.note ?? "")
    }
    .fullScreenCover(isPresented: $measuring) {
      CameraMeasure { ft in if let ft { length = String(format: "%.1f", ft) }; measuring = false }
    }
  }

  private func num(_ s: String) -> Double? { Double(s.replacingOccurrences(of: ",", with: ".").trimmingCharacters(in: .whitespaces)).flatMap { $0 > 0 ? $0 : nil } }

  private func saved() -> RoomScan.Extra {
    var x = extra
    x.lengthFt = num(length); x.widthFt = num(width); x.heightFt = num(height)
    x.count = Int(count.trimmingCharacters(in: .whitespaces)).flatMap { $0 > 0 ? $0 : nil }
    let n = note.trimmingCharacters(in: .whitespacesAndNewlines), w = what.trimmingCharacters(in: .whitespacesAndNewlines)
    x.note = extra.kind == "other" ? ([w, n].filter { !$0.isEmpty }.joined(separator: ": ")).nilIfEmpty : n.nilIfEmpty
    return x
  }
}

private extension String { var nilIfEmpty: String? { isEmpty ? nil : self } }

/// Measuring a length with the camera, like Apple's Measure app: aim the cross at a point and tap Mark, then the next
/// point, and so on. Several points follow a bend (a railing going down the stairs); the total is the sum.
struct CameraMeasure: View {
  @AppStorage("units") private var units = "ftin"
  let done: (Double?) -> Void
  @StateObject private var model = MeasureModel()

  var body: some View {
    ZStack {
      ARMeasureView(model: model).ignoresSafeArea()
      Image(systemName: "plus").font(.system(size: 34, weight: .thin)).foregroundStyle(.white).shadow(radius: 2)
      VStack(spacing: 12) {
        HStack { KRound(icon: "xmark") { done(nil) }.background(Circle().fill(K.bg.opacity(0.7))); Spacer() }
        Spacer()
        VStack(spacing: 10) {
          Text(model.points.count < 2 ? "Aim the cross at one end and tap Mark" : Fmt.len(model.totalFt, units))
            .font(.system(size: model.points.count < 2 ? 17 : 30, weight: .semibold)).monospacedDigit().foregroundStyle(K.ink)
          if let hint = model.hint { Text(hint).font(.system(size: 15)).foregroundStyle(K.warn) }
          else if model.points.count == 1 { Text("Now aim at the other end (or the next bend) and tap Mark").font(.system(size: 15)).foregroundStyle(K.muted) }
          HStack(spacing: 10) {
            KButton(title: "Mark", icon: "scope", kind: .primary) { model.mark() }
            KButton(title: "Undo", icon: "arrow.uturn.backward", kind: .line) { model.undo() }.disabled(model.points.isEmpty)
          }
          KButton(title: "Use this length", icon: "checkmark", kind: .line) { done(model.totalFt) }.disabled(model.points.count < 2)
        }
        .padding(16)
        .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(K.bg.opacity(0.88)))
      }
      .padding(16)
    }
    .preferredColorScheme(.dark)
  }
}

final class MeasureModel: ObservableObject {
  @Published var points: [simd_float3] = []
  @Published var hint: String?
  weak var view: ARSCNView?
  private var nodes: [SCNNode] = []

  var totalFt: Double {
    guard points.count >= 2 else { return 0 }
    return (1..<points.count).reduce(0.0) { $0 + Double(simd_distance(points[$1 - 1], points[$1])) } * Measure.ft
  }

  func mark() {
    guard let v = view else { return }
    let c = CGPoint(x: v.bounds.midX, y: v.bounds.midY)
    guard let q = v.raycastQuery(from: c, allowing: .estimatedPlane, alignment: .any), let hit = v.session.raycast(q).first else {
      hint = "Can't find a surface there. Move the phone slowly and try again."
      return
    }
    hint = nil
    let t = hit.worldTransform.columns.3, p = simd_float3(t.x, t.y, t.z)
    let dot = SCNNode(geometry: SCNSphere(radius: 0.008))
    dot.geometry?.firstMaterial?.diffuse.contents = UIColor.systemYellow
    dot.simdPosition = p
    v.scene.rootNode.addChildNode(dot)
    var added = [dot]
    if let last = points.last {
      let src = SCNGeometrySource(vertices: [SCNVector3(last.x, last.y, last.z), SCNVector3(p.x, p.y, p.z)])
      let line = SCNNode(geometry: SCNGeometry(sources: [src], elements: [SCNGeometryElement(indices: [Int32(0), Int32(1)], primitiveType: .line)]))
      line.geometry?.firstMaterial?.diffuse.contents = UIColor.systemYellow
      v.scene.rootNode.addChildNode(line)
      added.append(line)
    }
    nodes.append(contentsOf: added)
    // Remember how many nodes each point added, so Undo takes them all off.
    counts.append(added.count)
    points.append(p)
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
  }
  private var counts: [Int] = []

  func undo() {
    guard !points.isEmpty, let n = counts.popLast() else { return }
    points.removeLast()
    for _ in 0..<n { nodes.popLast()?.removeFromParentNode() }
  }
}

struct ARMeasureView: UIViewRepresentable {
  let model: MeasureModel
  func makeUIView(context: Context) -> ARSCNView {
    let v = ARSCNView()
    v.automaticallyUpdatesLighting = true
    let config = ARWorldTrackingConfiguration()
    config.planeDetection = [.horizontal, .vertical]
    if ARWorldTrackingConfiguration.supportsSceneReconstruction(.mesh) { config.sceneReconstruction = .mesh }
    v.session.run(config)
    model.view = v
    return v
  }
  func updateUIView(_ uiView: ARSCNView, context: Context) {}
  static func dismantleUIView(_ uiView: ARSCNView, coordinator: ()) { uiView.session.pause() }
}

import SceneKit
import SwiftUI
import UIKit

/// The scanned house (or one room) in 3D, plain and simple: no AR, just the model on a dark background to turn
/// with a finger, pinch to zoom, and three buttons to look at it from an angle, from above or from the front.
struct ModelViewer: View {
  let url: URL
  let title: String
  @Environment(\.dismiss) private var dismiss
  @State private var angle = ViewAngle.corner
  @State private var reset = 0

  var body: some View {
    ZStack {
      K.deep.ignoresSafeArea()
      ModelSceneView(url: url, angle: angle, reset: reset).ignoresSafeArea()
      VStack(spacing: 12) {
        HStack(spacing: 12) {
          Text(title).font(.system(size: 22, weight: .semibold)).foregroundStyle(K.ink).lineLimit(1).minimumScaleFactor(0.7)
          Spacer()
          KRound(icon: "xmark") { dismiss() }.background(K.deep.opacity(0.7), in: Circle())
        }
        Spacer()
        Text("Drag to turn · pinch to zoom · two fingers to slide").font(.system(size: 15)).foregroundStyle(K.muted)
        HStack(spacing: 8) {
          ForEach(ViewAngle.allCases, id: \.self) { a in
            Button { angle = a; reset += 1 } label: {
              Text(a.label).font(.system(size: 17, weight: angle == a ? .semibold : .regular))
                .frame(maxWidth: .infinity, minHeight: 50)
                .foregroundStyle(angle == a ? K.on : K.ink)
                .background(angle == a ? K.accent : K.panel, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(angle == a ? K.accent : K.line, lineWidth: 1))
            }
            .buttonStyle(.plain)
          }
        }
      }
      .padding(.horizontal, 18).padding(.vertical, 12)
    }
    .preferredColorScheme(.dark)
  }
}

enum ViewAngle: CaseIterable {
  case corner, top, front
  var label: String {
    switch self {
    case .corner: return "Angled"
    case .top: return "From above"
    case .front: return "Front"
    }
  }
}

struct ModelSceneView: UIViewRepresentable {
  let url: URL
  let angle: ViewAngle
  let reset: Int

  final class Coordinator { var shown = -1 }
  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeUIView(context: Context) -> SCNView {
    let v = SCNView()
    v.backgroundColor = K.ui(0x071428)
    v.allowsCameraControl = true
    v.autoenablesDefaultLighting = true
    v.antialiasingMode = .multisampling4X
    if let scene = try? SCNScene(url: url, options: nil) {
      // A soft light all round so no wall is lost in shadow, on top of the default light from the camera.
      let ambient = SCNNode()
      ambient.light = SCNLight()
      ambient.light?.type = .ambient
      ambient.light?.intensity = 450
      ambient.light?.color = UIColor.white
      scene.rootNode.addChildNode(ambient)
      v.scene = scene
    }
    return v
  }

  func updateUIView(_ v: SCNView, context: Context) {
    guard context.coordinator.shown != reset else { return }
    context.coordinator.shown = reset
    aim(v, animated: reset > 0)
  }

  /// The model's size and middle, from every piece of it in world space.
  private func bounds(_ root: SCNNode) -> (SCNVector3, Float)? {
    var lo = SCNVector3(Float.greatestFiniteMagnitude, Float.greatestFiniteMagnitude, Float.greatestFiniteMagnitude)
    var hi = SCNVector3(-Float.greatestFiniteMagnitude, -Float.greatestFiniteMagnitude, -Float.greatestFiniteMagnitude)
    var any = false
    root.enumerateHierarchy { node, _ in
      guard node.geometry != nil else { return }
      let (a, b) = node.boundingBox
      for x in [a.x, b.x] { for y in [a.y, b.y] { for z in [a.z, b.z] {
        let p = node.convertPosition(SCNVector3(x, y, z), to: nil)
        lo = SCNVector3(min(lo.x, p.x), min(lo.y, p.y), min(lo.z, p.z))
        hi = SCNVector3(max(hi.x, p.x), max(hi.y, p.y), max(hi.z, p.z))
        any = true
      } } }
    }
    guard any else { return nil }
    let center = SCNVector3((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, (lo.z + hi.z) / 2)
    let size = max(hi.x - lo.x, hi.y - lo.y, hi.z - lo.z)
    return (center, max(size, 1))
  }

  private func aim(_ v: SCNView, animated: Bool) {
    guard let scene = v.scene, let (c, s) = bounds(scene.rootNode) else { return }
    let cam = v.pointOfView ?? {
      let n = SCNNode()
      n.camera = SCNCamera()
      scene.rootNode.addChildNode(n)
      return n
    }()
    cam.camera?.zNear = 0.05
    cam.camera?.zFar = Double(s * 20)
    cam.camera?.fieldOfView = 50
    let d = s * 1.25
    let pos: SCNVector3
    switch angle {
    case .corner: pos = SCNVector3(c.x + d * 0.75, c.y + d * 0.9, c.z + d * 0.75)
    case .top: pos = SCNVector3(c.x, c.y + d * 1.4, c.z + 0.01)
    case .front: pos = SCNVector3(c.x, c.y + d * 0.25, c.z + d * 1.3)
    }
    SCNTransaction.begin()
    SCNTransaction.animationDuration = animated ? 0.45 : 0
    cam.position = pos
    cam.look(at: c, up: SCNVector3(0, 1, 0), localFront: SCNVector3(0, 0, -1))
    SCNTransaction.commit()
    v.pointOfView = cam
    v.defaultCameraController.target = c
  }
}

/// The floor plan drawn from the scan (the same page that goes to Homebase), to pinch and zoom, and to share.
struct FloorPlanViewer: View {
  let image: UIImage
  let title: String
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 12) {
      HStack(spacing: 12) {
        Text(title).font(.system(size: 22, weight: .semibold)).foregroundStyle(K.ink).lineLimit(1).minimumScaleFactor(0.7)
        Spacer()
        ShareLink(item: Image(uiImage: image), preview: SharePreview(title, image: Image(uiImage: image))) { KRoundLabel(icon: "square.and.arrow.up") }
        KRound(icon: "xmark") { dismiss() }
      }
      ZoomImage(image: image)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(K.line, lineWidth: 1))
      Text("Pinch to zoom. Rooms scanned together are in their real places, on a 1-foot grid.").font(.system(size: 15)).foregroundStyle(K.muted)
    }
    .padding(.horizontal, 18).padding(.vertical, 12)
    .background(K.bg.ignoresSafeArea())
    .preferredColorScheme(.dark)
  }
}

/// One photo from a scan, full screen: pinch to zoom, share, or remove it from the room.
struct PhotoViewer: View {
  let url: URL?
  let title: String
  let remove: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var confirm = false

  var body: some View {
    VStack(spacing: 12) {
      HStack(spacing: 12) {
        Text(title).font(.system(size: 22, weight: .semibold)).foregroundStyle(K.ink).lineLimit(1).minimumScaleFactor(0.7)
        Spacer()
        if let url { ShareLink(item: url) { KRoundLabel(icon: "square.and.arrow.up") } }
        KRound(icon: "trash") { confirm = true }
        KRound(icon: "xmark") { dismiss() }
      }
      if let url, let img = UIImage(contentsOfFile: url.path) {
        ZoomImage(image: img)
          .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
      } else {
        Spacer()
        Text("This photo isn't on the phone any more.").foregroundStyle(K.muted)
        Spacer()
      }
    }
    .padding(.horizontal, 18).padding(.vertical, 12)
    .background(K.bg.ignoresSafeArea())
    .preferredColorScheme(.dark)
    .confirmationDialog("Remove this photo from the room?", isPresented: $confirm, titleVisibility: .visible) {
      Button("Remove", role: .destructive) { dismiss(); DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { remove() } }
    } message: {
      Text("If it was already sent, it stays in Homebase and CompanyCam.")
    }
  }
}

struct ZoomImage: UIViewRepresentable {
  let image: UIImage

  final class Coordinator: NSObject, UIScrollViewDelegate {
    weak var view: UIView?
    func viewForZooming(in scrollView: UIScrollView) -> UIView? { view }
  }
  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeUIView(context: Context) -> UIScrollView {
    let s = UIScrollView()
    s.delegate = context.coordinator
    s.minimumZoomScale = 1
    s.maximumZoomScale = 8
    s.bouncesZoom = true
    s.backgroundColor = .white
    s.showsHorizontalScrollIndicator = false
    s.showsVerticalScrollIndicator = false
    let iv = UIImageView(image: image)
    iv.contentMode = .scaleAspectFit
    iv.translatesAutoresizingMaskIntoConstraints = false
    s.addSubview(iv)
    NSLayoutConstraint.activate([
      iv.leadingAnchor.constraint(equalTo: s.contentLayoutGuide.leadingAnchor),
      iv.trailingAnchor.constraint(equalTo: s.contentLayoutGuide.trailingAnchor),
      iv.topAnchor.constraint(equalTo: s.contentLayoutGuide.topAnchor),
      iv.bottomAnchor.constraint(equalTo: s.contentLayoutGuide.bottomAnchor),
      iv.widthAnchor.constraint(equalTo: s.frameLayoutGuide.widthAnchor),
      iv.heightAnchor.constraint(equalTo: s.frameLayoutGuide.heightAnchor),
    ])
    context.coordinator.view = iv
    return s
  }
  func updateUIView(_ s: UIScrollView, context: Context) {}
}

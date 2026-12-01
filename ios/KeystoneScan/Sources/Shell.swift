import AVFoundation
import SwiftUI
import UIKit
import WebKit

/*
 * Keystone on the iPhone: the same screens as the Android app (phone/assets/index.html and app.js, bundled in the
 * app), run in a web view, with the iPhone doing what the Android app's Java did. The page calls `window.Native`
 * (put in place below before the page loads) and gets answers back through `window.nativeDone(id, result)`:
 *   get / set            the page's small settings (synchronous get: the page gets a copy when it loads)
 *   http                 any https request, made by the app (no browser limits)
 *   pair                 the one-time handover from Connect phone on the laptop
 *   listen / speak / quiet   speech to text and reading aloud
 *   addPhotos            camera or library, shrunk to 2000px JPEG, posted to the job's Documents in Homebase
 *   scan                 measure rooms with LiDAR for a job, or with no job number the scans not on a job yet
 *   open                 phone numbers, emails, maps and links open in the iPhone's own apps
 */
struct ScanRequest: Identifiable { let id: String; let job: Job? }
struct ListenRequest: Identifiable { let id: String }
struct PhotoRequest { let id: String; let url: String; let headers: [String: String]; let title: String }
enum PhotoSource: Int, Identifiable { case camera, library; var id: Int { rawValue } }

final class Shell: NSObject, ObservableObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, AVSpeechSynthesizerDelegate {
  @Published var scanRequest: ScanRequest?
  @Published var listenRequest: ListenRequest?
  @Published var askPhotoSource = false
  @Published var photoSource: PhotoSource?

  let scans = ScanStore()
  let listener = Listener()
  private let voice = AVSpeechSynthesizer()
  private var photo: PhotoRequest?
  private var lastScan: (rooms: Int, sent: Bool) = (0, false)
  private(set) var web: WKWebView!

  static let background = UIColor(red: 0.04, green: 0.11, blue: 0.21, alpha: 1)

  override init() {
    super.init()
    voice.delegate = self
    let config = WKWebViewConfiguration()
    let content = WKUserContentController()
    content.add(self, name: "native")
    content.addUserScript(WKUserScript(source: Self.shim(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
    config.userContentController = content
    let w = WKWebView(frame: .zero, configuration: config)
    w.isOpaque = false
    w.backgroundColor = Self.background
    w.scrollView.backgroundColor = Self.background
    w.navigationDelegate = self
    w.uiDelegate = self
    if let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "assets") {
      w.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
    }
    web = w
  }

  /// `window.Native` for the page, with a copy of its settings so `get` can answer at once.
  private static func shim() -> String {
    let store = (try? JSONSerialization.data(withJSONObject: KV.all())).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    // "1.0.0 (build 5)": the build number is GitHub's run number, so every new app file shows a new one.
    let info = Bundle.main.infoDictionary
    let version = "\((info?["CFBundleShortVersionString"] as? String) ?? "") (build \((info?["CFBundleVersion"] as? String) ?? "?"))"
    return """
    (function () {
      const store = \(store);
      const post = (m) => window.webkit.messageHandlers.native.postMessage(m);
      window.Native = {
        platform: "ios",
        get: (k) => (k in store ? store[k] : ""),
        set: (k, v) => { const s = v == null ? "" : String(v); if (s) store[k] = s; else delete store[k]; post({ fn: "set", k: String(k), v: s }); },
        __put: (k, v) => { if (v) store[k] = v; else delete store[k]; },
        version: () => "\(version)",
        http: (id, method, url, headers, body) => post({ fn: "http", id, method, url, headers: headers || "{}", body: body == null ? null : String(body) }),
        pair: (id, address, code) => post({ fn: "pair", id, address, code }),
        listen: (id) => post({ fn: "listen", id }),
        addPhotos: (id, url, headers, title) => post({ fn: "addPhotos", id, url, headers, title }),
        scan: (id, job) => post({ fn: "scan", id, job }),
        speak: (t) => post({ fn: "speak", t: String(t || "") }),
        quiet: () => post({ fn: "quiet" }),
        open: (u) => post({ fn: "open", u: String(u) }),
      };
    })();
    """
  }

  // MARK: - Messages from the page

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let b = message.body as? [String: Any], let fn = b["fn"] as? String else { return }
    let id = b["id"] as? String ?? ""
    let s = { (k: String) in b[k] as? String ?? "" }
    switch fn {
    case "set": KV.set(s("k"), s("v"))
    case "http": http(id, method: s("method"), url: s("url"), headers: s("headers"), body: b["body"] as? String)
    case "pair": pair(id, address: s("address"), code: s("code"))
    case "listen": listen(id)
    case "addPhotos": addPhotos(id, url: s("url"), headers: s("headers"), title: s("title"))
    case "scan": scan(id, b["job"] as? [String: Any] ?? [:])
    case "speak": speak(s("t"))
    case "quiet": voice.stopSpeaking(at: .immediate)
    case "open": if let u = URL(string: s("u")) { UIApplication.shared.open(u) }
    default: break
    }
  }

  /// Answers the page's call `id` with `result`.
  func done(_ id: String, _ result: [String: Any]) {
    guard let r = try? JSONSerialization.data(withJSONObject: result), let rs = String(data: r, encoding: .utf8),
          let i = try? JSONSerialization.data(withJSONObject: [id]), let ids = String(data: i, encoding: .utf8) else { return }
    DispatchQueue.main.async { self.web.evaluateJavaScript("window.nativeDone(\(ids)[0], \(rs))") }
  }

  /// Updates the page's copy of a setting the app changed itself.
  private func put(_ key: String, _ value: String) {
    guard let d = try? JSONSerialization.data(withJSONObject: [key, value]), let js = String(data: d, encoding: .utf8) else { return }
    DispatchQueue.main.async { self.web.evaluateJavaScript("(function(a){ window.Native.__put(a[0], a[1]); })(\(js))") }
  }

  // MARK: - Web requests

  private func http(_ id: String, method: String, url: String, headers: String, body: String?) {
    guard url.hasPrefix("https://"), let u = URL(string: url) else { return done(id, ["error": "Only secure (https) addresses are allowed."]) }
    var r = URLRequest(url: u)
    r.httpMethod = method.isEmpty ? "GET" : method
    r.timeoutInterval = 90
    if let d = headers.data(using: .utf8), let h = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] {
      for (k, v) in h { r.setValue("\(v)", forHTTPHeaderField: k) }
    }
    if let body { r.httpBody = Data(body.utf8) }
    URLSession.shared.dataTask(with: r) { data, response, error in
      if let e = error as? URLError {
        let offline: [URLError.Code] = [.notConnectedToInternet, .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost, .dnsLookupFailed]
        return self.done(id, ["error": offline.contains(e.code) ? "No connection. Check your signal and try again." : e.localizedDescription])
      }
      if let error { return self.done(id, ["error": error.localizedDescription]) }
      let status = (response as? HTTPURLResponse)?.statusCode ?? 0
      self.done(id, ["status": status, "body": String(data: data ?? Data(), encoding: .utf8) ?? ""])
    }.resume()
  }

  private func pair(_ id: String, address: String, code: String) {
    Task {
      do {
        let setup = try await SetupStore.pair(address: address, code: code)
        put("setup", setup)
        done(id, ["ok": true])
      } catch {
        done(id, ["error": error.localizedDescription])
      }
    }
  }

  // MARK: - Speech

  private func listen(_ id: String) {
    voice.stopSpeaking(at: .immediate)
    listener.onFinish = { [weak self] text, problem in
      guard let self, self.listenRequest?.id == id else { return }
      self.done(id, problem != nil && text.isEmpty ? ["error": problem!] : ["text": text])
      self.listenRequest = nil
    }
    DispatchQueue.main.async { self.listenRequest = ListenRequest(id: id) }
  }

  /// The listening sheet was pulled down: whatever was heard so far is the answer.
  func listenDismissed() { listener.stop() }

  private func speak(_ text: String) {
    guard !text.isEmpty else { return spoken() }
    try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
    try? AVAudioSession.sharedInstance().setActive(true)
    let u = AVSpeechUtterance(string: text)
    u.voice = AVSpeechSynthesisVoice(language: "en-US")
    voice.stopSpeaking(at: .immediate)
    voice.speak(u)
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { spoken() }

  private func spoken() {
    DispatchQueue.main.async { self.web.evaluateJavaScript("window.onSpoken && window.onSpoken(true)") }
  }

  // MARK: - Photos

  private func addPhotos(_ id: String, url: String, headers: String, title: String) {
    let h = (headers.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any] ?? [:]).mapValues { "\($0)" }
    photo = PhotoRequest(id: id, url: url, headers: h, title: title)
    DispatchQueue.main.async { self.askPhotoSource = true }
  }

  /// The camera or library came back (empty when cancelled): send them, then tell the page.
  func photosPicked(_ images: [UIImage]) {
    photoSource = nil
    guard let req = photo else { return }
    photo = nil
    if images.isEmpty { return done(req.id, ["uploaded": 0, "failed": 0]) }
    Task {
      var ok = 0, bad = 0, last = ""
      for (i, image) in images.enumerated() {
        guard let jpg = Photos.shrink(image) else { bad += 1; continue }
        let name = "field-photo-\(Int(Date().timeIntervalSince1970 * 1000))-\(i + 1).jpg"
        let title = req.title + (images.count > 1 ? " (\(i + 1) of \(images.count))" : "")
        do {
          let (status, body) = try await Photos.upload(url: req.url, headers: req.headers, name: name, title: title, jpg: jpg)
          if (200..<300).contains(status) { ok += 1 } else { bad += 1; last = body }
        } catch {
          bad += 1; last = error.localizedDescription
        }
      }
      done(req.id, ["uploaded": ok, "failed": bad, "problem": String(last.prefix(300))])
    }
  }

  /// The picker was pulled down without choosing.
  func photoSheetDismissed() { if photo != nil { photosPicked([]) } }

  // MARK: - Measuring rooms

  private func scan(_ id: String, _ j: [String: Any]) {
    let n = (j["jobNumber"] as? Int) ?? Int("\(j["jobNumber"] ?? "")") ?? 0
    // No job number: the scans that aren't on a job yet (a house scanned before the job is in Homebase).
    guard n > 0 else {
      lastScan = (0, false)
      DispatchQueue.main.async { self.scanRequest = ScanRequest(id: id, job: nil) }
      return
    }
    let job = Job(id: j["id"] as? String ?? "", jobNumber: n, name: j["name"] as? String ?? "", address: j["address"] as? String ?? "", stage: j["stage"] as? String ?? "")
    lastScan = (scans.scan(for: job).rooms.count, false)
    DispatchQueue.main.async { self.scanRequest = ScanRequest(id: id, job: job) }
  }

  func scanClosed(rooms: Int, sent: Bool) {
    lastScan = (rooms, sent)
    scanRequest = nil
  }

  /// The scanner closed (by its Done button or pulled down): tell the page how it went.
  func scanDismissed(_ req: ScanRequest?) {
    guard let req else { return }
    done(req.id, ["rooms": lastScan.rooms, "sent": lastScan.sent])
  }

  // MARK: - The page's links, alerts and confirms

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url else { return decisionHandler(.cancel) }
    if url.isFileURL || url.scheme == "about" { return decisionHandler(.allow) }
    UIApplication.shared.open(url)
    decisionHandler(.cancel)
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
    if !present(a) { completionHandler() }
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    a.addAction(UIAlertAction(title: "No", style: .cancel) { _ in completionHandler(false) })
    a.addAction(UIAlertAction(title: "Yes", style: .default) { _ in completionHandler(true) })
    if !present(a) { completionHandler(false) }
  }

  private func present(_ vc: UIViewController) -> Bool {
    let root = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController
    var top = root
    while let next = top?.presentedViewController { top = next }
    guard let top else { return false }
    top.present(vc, animated: true)
    return true
  }
}

/// The web view inside SwiftUI.
struct WebShellView: UIViewRepresentable {
  let web: WKWebView
  func makeUIView(context: Context) -> WKWebView { web }
  func updateUIView(_ view: WKWebView, context: Context) {}
}

/// Field photos as the Android app sends them: at most 2000px on the long side, upright, JPEG, into the job's
/// Documents in Homebase (kind photo, "field-photo-*.jpg"), so the laptop files them the same way.
enum Photos {
  static func shrink(_ image: UIImage) -> Data? {
    let scale = min(1, 2000 / max(image.size.width, image.size.height))
    let size = CGSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let upright = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
    return upright.jpegData(compressionQuality: 0.85)
  }

  static func upload(url: String, headers: [String: String], name: String, title: String, jpg: Data) async throws -> (Int, String) {
    guard let u = URL(string: url) else { throw URLError(.badURL) }
    var r = URLRequest(url: u)
    r.httpMethod = "POST"
    r.timeoutInterval = 120
    for (k, v) in headers { r.setValue(v, forHTTPHeaderField: k) }
    r.setValue("phone-photo:\(name)", forHTTPHeaderField: "Idempotency-Key")
    let b = "keystone-\(UUID().uuidString)"
    r.setValue("multipart/form-data; boundary=\(b)", forHTTPHeaderField: "Content-Type")
    var body = Data()
    body.append("--\(b)\r\nContent-Disposition: form-data; name=\"kind\"\r\n\r\nphoto\r\n".data(using: .utf8)!)
    body.append("--\(b)\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\n\(title)\r\n".data(using: .utf8)!)
    body.append("--\(b)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(name)\"\r\nContent-Type: image/jpeg\r\n\r\n".data(using: .utf8)!)
    body.append(jpg)
    body.append("\r\n--\(b)--\r\n".data(using: .utf8)!)
    let (data, response) = try await URLSession.shared.upload(for: r, from: body)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(data: data, encoding: .utf8) ?? "")
  }
}

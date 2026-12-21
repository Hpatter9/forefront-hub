import AVFoundation
import SwiftUI
import UIKit
import UserNotifications
import WebKit

/*
 * Keystone on the iPhone: the same screens as the Android app (phone/assets/index.html and app.js, bundled in the
 * app), run in a web view, with the iPhone doing what the Android app's Java did. The page calls `window.Native`
 * (put in place below before the page loads) and gets answers back through `window.nativeDone(id, result)`:
 *   get / set            the page's small settings (synchronous get: the page gets a copy when it loads)
 *   http                 any https request, made by the app (no browser limits)
 *   pair                 the one-time handover from Connect phone on the laptop
 *   listen / speak / quiet   speech to text and reading aloud
 *   addPhotos            camera or library, shrunk to 2000px JPEG, kept on the phone (Outbox.swift) until they're in
 *                        the job's Documents in Homebase
 *   scan                 measure rooms with LiDAR for a job, or with no job number the scans not on a job yet
 *   open                 phone numbers, emails, maps and links open in the iPhone's own apps
 * The page can also read get("expires") (when the installed app stops opening, "" when not known) and get("unsent")
 * (what's still on the phone, as JSON); window.onUnsent() is called when that changes and window.onForeground() when
 * the app comes back to the front.
 */
struct ScanRequest: Identifiable { let id: String; let job: Job? }
struct ListenRequest: Identifiable { let id: String }
struct PhotoRequest { let id: String; let job: Job; let title: String }
enum PhotoSource: Int, Identifiable { case camera, library; var id: Int { rawValue } }

@MainActor final class Shell: NSObject, ObservableObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, AVSpeechSynthesizerDelegate {
  @Published var scanRequest: ScanRequest?
  @Published var listenRequest: ListenRequest?
  @Published var askPhotoSource = false
  @Published var photoSource: PhotoSource?

  let scans = ScanStore()
  let outbox = Outbox()
  let listener = Listener()
  private let voice = AVSpeechSynthesizer()
  /// The page's call that's waiting for what he says (its own copy: the sheet's is gone once it's pulled down).
  private var listening: String?
  /// What's being read aloud now.
  private var reading: AVSpeechUtterance?
  private var photo: PhotoRequest?
  private var lastScan: (rooms: Int, sent: Bool) = (0, false)
  private(set) var web: WKWebView!
  /// This load of the page: answers to calls from before a reload aren't given to the new page.
  private var run = ""
  private var needsReload = false
  private var away = false
  private var unsent = "[]"

  static let background = UIColor(red: 0.04, green: 0.11, blue: 0.21, alpha: 1)

  override init() {
    super.init()
    voice.delegate = self
    let config = WKWebViewConfiguration()
    let content = WKUserContentController()
    content.add(self, name: "native")
    config.userContentController = content
    let w = WKWebView(frame: .zero, configuration: config)
    w.isOpaque = false
    w.backgroundColor = Self.background
    w.scrollView.backgroundColor = Self.background
    w.navigationDelegate = self
    w.uiDelegate = self
    web = w
    outbox.start(scans)
    unsent = outbox.unsentText()
    outbox.changed = { [weak self] in self?.unsentChanged() }
    loadPage()
    NotificationCenter.default.addObserver(self, selector: #selector(wentAway), name: UIApplication.didEnterBackgroundNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(cameBack), name: UIApplication.didBecomeActiveNotification, object: nil)
    Expiry.remind()
    outbox.pump()
  }

  /// Loads the page with the settings as they are now.
  private func loadPage() {
    needsReload = false
    run = String(UUID().uuidString.prefix(8))
    let content = web.configuration.userContentController
    content.removeAllUserScripts()
    content.addUserScript(WKUserScript(source: Self.shim(run: run, unsent: unsent), injectionTime: .atDocumentStart, forMainFrameOnly: true))
    if let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "assets") {
      web.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
    }
  }

  /// iOS shut the page down to free memory (during a scan, or after hours in the background): start it again.
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    if UIApplication.shared.applicationState == .background { needsReload = true } else { loadPage() }
  }

  /// Loaded: anything that went while it was loading.
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { tellUnsent() }

  @objc private func wentAway() { away = true }

  /// Back in front (not just a notification banner or Control Center closing).
  @objc private func cameBack() {
    guard away else { return }
    away = false
    if needsReload { loadPage() } else { web.evaluateJavaScript("window.onForeground && window.onForeground()") }
    outbox.tryNow()
  }

  /// Something was sent, or is newly waiting: the page's copy, then the page is told.
  private func unsentChanged() {
    let now = outbox.unsentText()
    if now == unsent { return }
    unsent = now
    tellUnsent()
  }

  private func tellUnsent() {
    put("unsent", unsent)
    DispatchQueue.main.async { self.web.evaluateJavaScript("window.onUnsent && window.onUnsent()") }
  }

  /// `window.Native` for the page, with a copy of its settings so `get` can answer at once.
  private static func shim(run: String, unsent: String) -> String {
    var settings = KV.all()
    settings["unsent"] = unsent
    settings["expires"] = Expiry.date.map { ISO8601DateFormatter().string(from: $0) } ?? ""
    let store = (try? JSONSerialization.data(withJSONObject: settings)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    // "1.0.0 (build 5)": the build number is GitHub's run number, so every new app file shows a new one.
    let info = Bundle.main.infoDictionary
    let version = "\((info?["CFBundleShortVersionString"] as? String) ?? "") (build \((info?["CFBundleVersion"] as? String) ?? "?"))"
    return """
    (function () {
      const store = \(store);
      const post = (m) => window.webkit.messageHandlers.native.postMessage(m.id == null ? m : { ...m, id: "\(run):" + m.id });
      window.Native = {
        platform: "ios",
        get: (k) => (k in store ? store[k] : ""),
        set: (k, v) => { const s = v == null ? "" : String(v); if (s) store[k] = s; else delete store[k]; post({ fn: "set", k: String(k), v: s }); },
        __put: (k, v) => { if (v) store[k] = v; else delete store[k]; },
        version: () => "\(version)",
        http: (id, method, url, headers, body) => post({ fn: "http", id, method, url, headers: headers || "{}", body: body == null ? null : String(body) }),
        pair: (id, address, code) => post({ fn: "pair", id, address, code }),
        listen: (id) => post({ fn: "listen", id }),
        addPhotos: (id, url, headers, title, job) => post({ fn: "addPhotos", id, url, title, job: job || null }),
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
    case "addPhotos": addPhotos(id, url: s("url"), title: s("title"), job: b["job"] as? [String: Any] ?? [:])
    case "scan": scan(id, b["job"] as? [String: Any] ?? [:])
    case "speak": speak(s("t"))
    case "quiet": voice.stopSpeaking(at: .immediate)
    case "open": if let u = URL(string: s("u")) { UIApplication.shared.open(u) }
    default: break
    }
  }

  /// Answers the page's call `id` with `result` (unless the page has been loaded again since it asked).
  func done(_ id: String, _ result: [String: Any]) {
    guard let r = try? JSONSerialization.data(withJSONObject: result), let rs = String(data: r, encoding: .utf8) else { return }
    DispatchQueue.main.async {
      let tag = self.run + ":"
      guard id.hasPrefix(tag), let i = try? JSONSerialization.data(withJSONObject: [String(id.dropFirst(tag.count))]), let ids = String(data: i, encoding: .utf8) else { return }
      self.web.evaluateJavaScript("window.nativeDone(\(ids)[0], \(rs))")
    }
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
    // A note or a call being saved gets to finish if he puts the phone away.
    let hold = r.httpMethod == "GET" ? nil : Hold("Save")
    URLSession.shared.dataTask(with: r) { data, response, error in
      defer { DispatchQueue.main.async { hold?.end() } }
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
    if let old = listening { done(old, ["text": ""]) }
    listening = id
    listener.onFinish = { [weak self] text, problem in
      guard let self, self.listening == id else { return }
      self.listening = nil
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
    reading = u
    voice.speak(u)
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { quiet(after: utterance); spoken() }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { quiet(after: utterance) }

  /// Done reading aloud: music or a podcast comes back up, unless something else is being read or he's talking.
  private func quiet(after utterance: AVSpeechUtterance) {
    DispatchQueue.main.async {
      guard self.reading === utterance else { return }
      self.reading = nil
      if self.listening == nil { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    }
  }

  private func spoken() {
    DispatchQueue.main.async { self.web.evaluateJavaScript("window.onSpoken && window.onSpoken(true)") }
  }

  // MARK: - Photos

  private func addPhotos(_ id: String, url: String, title: String, job j: [String: Any]) {
    guard SetupStore.load() != nil else { return done(id, ["error": "This iPhone isn't connected to Keystone. Connect it from Settings in Keystone."]) }
    // The job's Homebase id is in the address (…/projects/<id>/documents), when the page has looked it up.
    let parts = url.components(separatedBy: "/")
    let at = parts.firstIndex(of: "projects").map { $0 + 1 } ?? parts.count
    let n = (j["jobNumber"] as? Int) ?? Int("\(j["jobNumber"] ?? "")") ?? 0
    let job = Job(id: at < parts.count ? parts[at] : "", jobNumber: n, name: j["name"] as? String ?? "", address: "", stage: "")
    guard n > 0 || !job.id.isEmpty else { return done(id, ["error": "Open the job again, then add the photos."]) }
    photo = PhotoRequest(id: id, job: job, title: title)
    DispatchQueue.main.async { self.askPhotoSource = true }
  }

  /// The camera came back (empty when cancelled).
  func photosPicked(_ images: [UIImage]) { send(images.count) { i in images[i] } }

  /// The library came back with what he picked.
  func libraryPicked(_ picks: [NSItemProvider]) { send(picks.count) { i in try await Photos.load(picks[i]) } }

  /// Closes the picker, then reads the photos one at a time, keeps each on the phone and sends it. The page hears how
  /// it went once each has been tried; one that didn't go stays on the phone and is tried again by itself.
  private func send(_ count: Int, _ image: @escaping (Int) async throws -> UIImage) {
    photoSource = nil
    guard let req = photo else { return }
    photo = nil
    if count == 0 { return done(req.id, ["uploaded": 0, "failed": 0]) }
    let hold = Hold("Add photos")
    Task {
      var names: [String] = [], unread = 0, problems: [String] = []
      for i in 0..<count {
        do {
          let title = req.title + (count > 1 ? " (\(i + 1) of \(count))" : "")
          let picture = try await image(i)
          names.append(try outbox.add(photo: picture, job: req.job, title: title, number: i + 1))
          outbox.pump()
        } catch {
          unread += 1
          problems = ["\(unread) couldn't be read or saved on this phone (\(error.localizedDescription)). Pick \(unread == 1 ? "it" : "them") again."]
        }
      }
      unsentChanged()
      await outbox.tried(names)
      let waiting = outbox.items.filter { names.contains($0.id) }
      if let w = waiting.first { problems.insert("\(waiting.count) kept on this phone, sent by itself when there's signal (\(w.homebaseWhy ?? "still sending")).", at: 0) }
      done(req.id, ["uploaded": names.count - waiting.count, "failed": waiting.count + unread, "problem": problems.joined(separator: " ")])
      hold.end()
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
    done(req.id, ["rooms": lastScan.rooms, "sent": lastScan.sent, "sending": req.job.map { outbox.sending($0.jobNumber) } ?? false])
    unsentChanged()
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

/// When the installed app stops opening: Apple's limit on an app installed without a developer account (7 days), read
/// from the paper Apple puts in the app when it's installed. Nil when there isn't one (TestFlight).
enum Expiry {
  static let date: Date? = {
    guard let u = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"), let d = try? Data(contentsOf: u),
          let a = d.range(of: Data("<?xml".utf8)), let b = d.range(of: Data("</plist>".utf8), in: a.lowerBound..<d.endIndex) else { return nil }
    let plist = try? PropertyListSerialization.propertyList(from: d.subdata(in: a.lowerBound..<b.upperBound), options: [], format: nil)
    return (plist as? [String: Any])?["ExpirationDate"] as? Date
  }()

  /// A notice on the phone at 6 pm the evening before, for when Keystone hasn't been opened. "Provisional": iOS files
  /// it quietly in Notification Center without asking first. A fresh install replaces it with its own date.
  static func remind() {
    guard let date else { return }
    let center = UNUserNotificationCenter.current()
    center.requestAuthorization(options: [.alert, .sound, .provisional]) { ok, _ in
      let cal = Calendar.current
      guard ok, let before = cal.date(byAdding: .day, value: -1, to: date), let at = cal.date(bySettingHour: 18, minute: 0, second: 0, of: before), at > Date() else { return }
      let note = UNMutableNotificationContent()
      note.title = "Keystone stops opening tomorrow at \(date.formatted(date: .omitted, time: .shortened))"
      note.body = "Install it again from the PC with Sideloadly, over the top. Don't delete it first: scans not sent yet would go with it."
      let when = UNCalendarNotificationTrigger(dateMatching: cal.dateComponents([.year, .month, .day, .hour, .minute], from: at), repeats: false)
      center.add(UNNotificationRequest(identifier: "keystone-expires", content: note, trigger: when))
    }
  }
}

enum PhotoError: LocalizedError {
  case unreadable
  var errorDescription: String? { "The photo couldn't be read" }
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

  /// One photo picked from the library; it may have to come down from iCloud first.
  static func load(_ pick: NSItemProvider) async throws -> UIImage {
    try await withCheckedThrowingContinuation { (c: CheckedContinuation<UIImage, Error>) in
      guard pick.canLoadObject(ofClass: UIImage.self) else { return c.resume(throwing: PhotoError.unreadable) }
      _ = pick.loadObject(ofClass: UIImage.self) { object, error in
        if let image = object as? UIImage { c.resume(returning: image) } else { c.resume(throwing: error ?? PhotoError.unreadable) }
      }
    }
  }
}

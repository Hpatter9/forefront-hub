import Foundation

/// The job's own folder in Google Drive ("Keystone/Jobs/<job# name>/"), written to straight from the phone so a scan
/// is there the moment it's sent: Claude (or anyone with the folder) can use it without Keystone on the PC running.
/// Uses the Google sign-in that came over with Connect phone. Files are only ever added, never changed or removed;
/// one already there under the same name is left alone. The names stay the same until the scan changes (Outbox.swift), so
/// Send twice, or the PC's own copy later, makes no doubles.
final class DriveClient {
  private let clientId: String, clientSecret: String, refreshToken: String
  private var token = ""
  private let api = "https://www.googleapis.com/drive/v3/files"
  private static let folderType = "application/vnd.google-apps.folder"

  init?() {
    guard let raw = SetupStore.raw(), let o = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any],
          let g = o["google"] as? [String: Any], let id = g["clientId"] as? String, let secret = g["clientSecret"] as? String,
          let rt = g["refreshToken"] as? String, !rt.isEmpty else { return nil }
    clientId = id; clientSecret = secret; refreshToken = rt
  }

  private func fail(_ s: String, _ code: Int = 1) -> NSError { NSError(domain: "Drive", code: code, userInfo: [NSLocalizedDescriptionKey: s]) }

  private func form(_ s: String) -> String {
    var ok = CharacterSet.alphanumerics; ok.insert(charactersIn: "-._~")
    return s.addingPercentEncoding(withAllowedCharacters: ok) ?? s
  }

  private func access() async throws -> String {
    if !token.isEmpty { return token }
    var r = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!)
    r.httpMethod = "POST"
    r.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    r.httpBody = "client_id=\(form(clientId))&client_secret=\(form(clientSecret))&refresh_token=\(form(refreshToken))&grant_type=refresh_token".data(using: .utf8)
    let (d, _) = try await URLSession.shared.data(for: r)
    guard let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], let t = j["access_token"] as? String else {
      throw fail("Google didn't accept this phone's sign-in. Connect the phone again from the laptop.", 401)
    }
    token = t
    return t
  }

  private func send(_ r: URLRequest) async throws -> Data {
    var r = r
    r.setValue("Bearer \(try await access())", forHTTPHeaderField: "Authorization")
    r.timeoutInterval = 120
    let (d, response) = try await URLSession.shared.data(for: r)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard (200..<300).contains(status) else { throw fail("Google Drive: \(status)", status) }
    return d
  }

  private func quoted(_ s: String) -> String { s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'") }

  private func list(_ q: String) async throws -> [[String: Any]] {
    var c = URLComponents(string: api)!
    c.queryItems = [URLQueryItem(name: "q", value: q), URLQueryItem(name: "fields", value: "files(id,name,parents)"), URLQueryItem(name: "pageSize", value: "1000"),
                    URLQueryItem(name: "supportsAllDrives", value: "true"), URLQueryItem(name: "includeItemsFromAllDrives", value: "true")]
    // URLComponents leaves "+" alone, which Google reads as a space.
    c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    let d = try await send(URLRequest(url: c.url!))
    return ((try? JSONSerialization.jsonObject(with: d)) as? [String: Any])?["files"] as? [[String: Any]] ?? []
  }

  /// A folder by name inside another, made when it isn't there yet.
  private func folder(_ name: String, in parent: String) async throws -> String {
    if let id = try await list("name = '\(quoted(name))' and '\(quoted(parent))' in parents and mimeType = '\(Self.folderType)' and trashed = false").first?["id"] as? String { return id }
    var r = URLRequest(url: URL(string: api + "?supportsAllDrives=true&fields=id")!)
    r.httpMethod = "POST"
    r.setValue("application/json", forHTTPHeaderField: "Content-Type")
    r.httpBody = try JSONSerialization.data(withJSONObject: ["name": name, "mimeType": Self.folderType, "parents": [parent]])
    guard let id = ((try? JSONSerialization.jsonObject(with: try await send(r))) as? [String: Any])?["id"] as? String else { throw fail("Google Drive couldn't make the \(name) folder.") }
    return id
  }

  /// The job's folder: the one Keystone's job list names, else one starting with the job number, else a new
  /// "<number> <name>" folder (Keystone on the PC adopts it at its next sync).
  func jobFolder(number: Int, name: String) async throws -> String {
    guard let cards = try await list("name = 'keystone-jobs.json' and trashed = false").first,
          let cardsId = cards["id"] as? String, let jobs = (cards["parents"] as? [String])?.first else {
      throw fail("Couldn't find the Keystone job folders in Google Drive.")
    }
    var folderName: String?
    // (Not read because the signal dropped: try again later, rather than make the job a second folder.)
    let d = try await send(URLRequest(url: URL(string: "\(api)/\(cardsId)?alt=media&supportsAllDrives=true")!))
    if let all = ((try? JSONSerialization.jsonObject(with: d)) as? [String: Any])?["jobs"] as? [[String: Any]],
       let card = all.first(where: { ($0["jobNumber"] as? Int) == number }) { folderName = card["folder"] as? String }
    let inJobs = "'\(quoted(jobs))' in parents and mimeType = '\(Self.folderType)' and trashed = false"
    if let n = folderName, let id = try await list("name = '\(quoted(n))' and \(inJobs)").first?["id"] as? String { return id }
    let hits = try await list("name contains '\(number)' and \(inJobs)")
    if let id = hits.first(where: { let n = $0["name"] as? String ?? ""; return n == "\(number)" || n.hasPrefix("\(number) ") })?["id"] as? String { return id }
    let clean = name.replacingOccurrences(of: "[\\\\/:*?\"<>|]+", with: " ", options: .regularExpression).trimmingCharacters(in: CharacterSet(charactersIn: " ."))
    return try await folder(clean.isEmpty ? "\(number)" : "\(number) \(clean)", in: jobs)
  }

  /// One of the job's subfolders ("sketch", or "photos/field"), with the names of the files already in it.
  func place(_ path: String, in job: String) async throws -> (id: String, names: Set<String>) {
    var id = job
    for part in path.split(separator: "/") { id = try await folder(String(part), in: id) }
    let names = try await list("'\(quoted(id))' in parents and trashed = false").compactMap { $0["name"] as? String }
    return (id, Set(names))
  }

  func upload(name: String, mime: String, data: Data, to parent: String) async throws {
    let b = "keystone-\(UUID().uuidString)"
    var r = URLRequest(url: URL(string: "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id")!)
    r.httpMethod = "POST"
    r.setValue("multipart/related; boundary=\(b)", forHTTPHeaderField: "Content-Type")
    let meta = try JSONSerialization.data(withJSONObject: ["name": name, "parents": [parent]])
    var body = Data()
    body.append("--\(b)\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".data(using: .utf8)!)
    body.append(meta)
    body.append("\r\n--\(b)\r\nContent-Type: \(mime)\r\n\r\n".data(using: .utf8)!)
    body.append(data)
    body.append("\r\n--\(b)--\r\n".data(using: .utf8)!)
    r.httpBody = body
    _ = try await send(r)
  }
}

import CommonCrypto
import CryptoKit
import Foundation
import Security

/// What the app needs from Keystone on the laptop: the Homebase address and key, and who Hunter is. It arrives once,
/// over the home or office Wi-Fi, locked with the 6-digit code the laptop shows (the same "Connect phone" handover
/// the Android app uses: AES-256-GCM under a key stretched from the code with PBKDF2-SHA256).
struct Setup: Codable {
  struct Homebase: Codable { var url: String; var token: String }
  struct Me: Codable { var name: String; var email: String }
  var homebase: Homebase
  var me: Me
}

enum SetupError: LocalizedError {
  case address, unreachable, notOffering, wrongCode, bad, notKept
  var errorDescription: String? {
    switch self {
    case .address: return "That doesn't look like the address the laptop shows (like 192.168.1.20:4320)."
    case .unreachable: return "Couldn't reach the laptop. Make sure the iPhone is on the same Wi-Fi and the Connect phone window is still open."
    case .notOffering: return "Keystone on the laptop isn't offering a connection right now. Double-click Connect phone again."
    case .wrongCode: return "That code didn't match. Check the 6 digits on the laptop."
    case .notKept: return "The iPhone couldn't save the sign-in. Unlock the phone and try again."
    case .bad: return "What the laptop sent couldn't be read. Double-click Connect phone again."
    }
  }
}

enum SetupStore {
  private static let account = "keystone-setup"

  /// The whole setup from the laptop as it came (keys, contacts, shop stock...), kept in the iPhone's Keychain
  /// (never in a plain file). The Keystone screens read it as text; the scanner reads the part it needs.
  static func raw() -> String? {
    let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrAccount as String: account, kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
    var out: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }

  static func load() -> Setup? {
    guard let s = raw() else { return nil }
    return try? JSONDecoder().decode(Setup.self, from: Data(s.utf8))
  }

  /// Replaces the setup in the Keychain, and checks it's there. When it can't be saved, the old one stays.
  @discardableResult
  static func save(_ data: Data) -> Bool {
    let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrAccount as String: account]
    let new: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
    var status = SecItemUpdate(q as CFDictionary, new as CFDictionary)
    if status == errSecItemNotFound { status = SecItemAdd(q.merging(new) { _, n in n } as CFDictionary, nil) }
    return status == errSecSuccess && raw() == String(data: data, encoding: .utf8)
  }

  static func forget() {
    SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrAccount as String: account] as CFDictionary)
  }

  /// Fetches the locked setup from the laptop and opens it with the code. Returns it as text.
  static func pair(address: String, code: String) async throws -> String {
    let host = address.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "http://", with: "").replacingOccurrences(of: "https://", with: "").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard host.range(of: "^[0-9A-Za-z.\\-]+(:\\d+)?$", options: .regularExpression) != nil, let url = URL(string: "http://\(host)/pair") else { throw SetupError.address }
    let data: Data, response: URLResponse
    do { (data, response) = try await URLSession.shared.data(from: url) } catch { throw SetupError.unreachable }
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw SetupError.notOffering }
    guard let box = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let salt = Data(base64Encoded: box["salt"] as? String ?? ""), let iv = Data(base64Encoded: box["iv"] as? String ?? ""),
          let sealed = Data(base64Encoded: box["data"] as? String ?? ""), let rounds = box["rounds"] as? Int, sealed.count > 16 else { throw SetupError.bad }
    let digits = code.filter(\.isNumber)
    let key = try pbkdf2(password: digits, salt: salt, rounds: rounds)
    let plain: Data
    do {
      let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: sealed.prefix(sealed.count - 16), tag: sealed.suffix(16))
      plain = try AES.GCM.open(box, using: SymmetricKey(data: key))
    } catch { throw SetupError.wrongCode }
    guard let setup = try? JSONDecoder().decode(Setup.self, from: plain), !setup.homebase.token.isEmpty, let text = String(data: plain, encoding: .utf8) else { throw SetupError.bad }
    guard save(plain) else { throw SetupError.notKept }
    return text
  }

  private static func pbkdf2(password: String, salt: Data, rounds: Int) throws -> Data {
    var key = Data(count: 32)
    let pw = Array(password.utf8)
    let status = key.withUnsafeMutableBytes { k in
      salt.withUnsafeBytes { s in
        CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), pw.map { Int8(bitPattern: $0) }, pw.count,
                             s.bindMemory(to: UInt8.self).baseAddress, salt.count,
                             CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256), UInt32(rounds),
                             k.bindMemory(to: UInt8.self).baseAddress, 32)
      }
    }
    guard status == kCCSuccess else { throw SetupError.bad }
    return key
  }
}

/// The Keystone screens' own small settings (hands-free, recent jobs, the day's cache...), as text by name, like the
/// Android app keeps them. "setup" is the exception: it lives in the Keychain.
enum KV {
  private static let prefix = "kv."
  static func all() -> [String: String] {
    var out: [String: String] = [:]
    for (k, v) in UserDefaults.standard.dictionaryRepresentation() where k.hasPrefix(prefix) {
      if let s = v as? String { out[String(k.dropFirst(prefix.count))] = s }
    }
    if let s = SetupStore.raw() { out["setup"] = s }
    return out
  }
  static func set(_ key: String, _ value: String) {
    if key == "setup" {
      if value.isEmpty { SetupStore.forget() } else { SetupStore.save(Data(value.utf8)) }
      return
    }
    if value.isEmpty { UserDefaults.standard.removeObject(forKey: prefix + key) } else { UserDefaults.standard.set(value, forKey: prefix + key) }
  }
}

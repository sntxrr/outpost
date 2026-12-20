import Foundation

/// Background download resume data embeds the original request, including its
/// `Authorization` header, which may have expired by the time the user resumes.
/// This swaps in a fresh token so the transfer continues from its offset.
///
/// Resume data is a keyed archive (iOS 12 and later) or a plain property list (older
/// systems) whose request entries are themselves keyed archives of `NSURLRequest`. The
/// request encoding is private and changes between OS releases, so instead of decoding
/// requests this edits the `Bearer …` string in each archive's object table and leaves
/// every other byte of state alone.
public enum ResumeDataRewriter {
  static let requestKeys = ["NSURLSessionResumeCurrentRequest", "NSURLSessionResumeOriginalRequest"]
  private static let bearerPrefix = "Bearer "

  /// Returns rewritten resume data, or nil when no bearer token was found to replace
  /// (callers then start the download over rather than resume with a stale token).
  public static func replacingAuthorization(in resumeData: Data, with token: String) -> Data? {
    let replacement = bearerPrefix + token
    guard let root = try? PropertyListSerialization.propertyList(from: resumeData, options: [], format: nil) else {
      return nil
    }
    if var archive = root as? [String: Any], archive["$archiver"] != nil {
      guard rewriteArchive(&archive, replacement: replacement) > 0 else { return nil }
      return try? PropertyListSerialization.data(fromPropertyList: archive, format: .binary, options: 0)
    }
    guard var plist = root as? [String: Any] else { return nil }
    var rewrote = 0
    for key in requestKeys {
      guard let data = plist[key] as? Data, let updated = rewriteArchiveData(data, replacement: replacement) else {
        continue
      }
      plist[key] = updated
      rewrote += 1
    }
    guard rewrote > 0 else { return nil }
    return try? PropertyListSerialization.data(fromPropertyList: plist, format: .binary, options: 0)
  }

  /// Rewrites a nested keyed archive held as raw data; nil when it held no bearer token.
  private static func rewriteArchiveData(_ data: Data, replacement: String) -> Data? {
    guard var archive = (try? PropertyListSerialization.propertyList(from: data, options: [], format: nil)) as? [String: Any],
          archive["$archiver"] != nil,
          rewriteArchive(&archive, replacement: replacement) > 0 else {
      return nil
    }
    return try? PropertyListSerialization.data(fromPropertyList: archive, format: .binary, options: 0)
  }

  /// Replaces bearer strings in a keyed archive's object table, descending into data
  /// objects that are themselves keyed archives. Returns how many it replaced.
  private static func rewriteArchive(_ archive: inout [String: Any], replacement: String) -> Int {
    guard var objects = archive["$objects"] as? [Any] else { return 0 }
    var count = 0
    for index in objects.indices {
      switch objects[index] {
      case let string as String where string.hasPrefix(bearerPrefix):
        objects[index] = replacement
        count += 1
      case let string as String:
        if let updated = rewriteEncodedHeaders(string, replacement: replacement) {
          objects[index] = updated
          count += 1
        }
      case let data as Data:
        if let updated = rewriteArchiveData(data, replacement: replacement) {
          objects[index] = updated
          count += 1
        }
      case var object as [String: Any]:
        if let string = object["NS.string"] as? String, string.hasPrefix(bearerPrefix) {
          object["NS.string"] = replacement
          objects[index] = object
          count += 1
        } else if let data = object["NS.data"] as? Data, let updated = rewriteArchiveData(data, replacement: replacement) {
          object["NS.data"] = updated
          objects[index] = object
          count += 1
        }
      default:
        continue
      }
    }
    archive["$objects"] = objects
    return count
  }

  /// `NSURLRequest` archives also keep the headers as a base64 property list of
  /// `[name: [values]]` behind a short whitespace prefix (the `__hhaa__` entry), and
  /// decoding prefers that copy. Returns the string with its bearer value replaced.
  private static func rewriteEncodedHeaders(_ string: String, replacement: String) -> String? {
    let marker = "YnBsaXN0" // base64 of "bplist"
    guard let start = string.range(of: marker)?.lowerBound else { return nil }
    let prefix = string[..<start]
    guard prefix.allSatisfy(\.isWhitespace),
          let data = Data(base64Encoded: String(string[start...]), options: .ignoreUnknownCharacters),
          var headers = (try? PropertyListSerialization.propertyList(from: data, options: [], format: nil)) as? [String: Any] else {
      return nil
    }
    var changed = false
    for (name, value) in headers {
      if let text = value as? String, text.hasPrefix(bearerPrefix) {
        headers[name] = replacement
        changed = true
      } else if let values = value as? [Any], values.contains(where: { ($0 as? String)?.hasPrefix(bearerPrefix) == true }) {
        headers[name] = values.map { ($0 as? String)?.hasPrefix(bearerPrefix) == true ? replacement : $0 }
        changed = true
      }
    }
    guard changed,
          let encoded = try? PropertyListSerialization.data(fromPropertyList: headers, format: .binary, options: 0) else {
      return nil
    }
    return String(prefix) + encoded.base64EncodedString()
  }

  /// The resume dictionary, whichever shape it was stored in.
  public static func resumeDictionary(_ resumeData: Data) -> [String: Any]? {
    if let unarchiver = try? NSKeyedUnarchiver(forReadingFrom: resumeData) {
      unarchiver.requiresSecureCoding = false
      defer { unarchiver.finishDecoding() }
      for key in [NSKeyedArchiveRootObjectKey, "NSKeyedArchiveRootObjectKey"] {
        if let dictionary = unarchiver.decodeObject(forKey: key) as? NSDictionary {
          return dictionary as? [String: Any]
        }
      }
    }
    return (try? PropertyListSerialization.propertyList(from: resumeData, format: nil)) as? [String: Any]
  }

  static func unarchiveRequest(_ data: Data) -> URLRequest? {
    guard let unarchiver = try? NSKeyedUnarchiver(forReadingFrom: data) else { return nil }
    unarchiver.requiresSecureCoding = false
    defer { unarchiver.finishDecoding() }
    for key in [NSKeyedArchiveRootObjectKey, "NSKeyedArchiveRootObjectKey"] {
      if let request = unarchiver.decodeObject(forKey: key) as? NSURLRequest {
        return request as URLRequest
      }
    }
    return nil
  }

  static func archiveRequest(_ request: URLRequest) -> Data? {
    let archiver = NSKeyedArchiver(requiringSecureCoding: false)
    archiver.encode(request as NSURLRequest, forKey: NSKeyedArchiveRootObjectKey)
    archiver.finishEncoding()
    return archiver.encodedData
  }
}

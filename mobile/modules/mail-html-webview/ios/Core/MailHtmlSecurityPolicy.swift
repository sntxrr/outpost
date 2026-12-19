import CryptoKit
import Foundation

public enum MailHtmlFirewallMode: String, Equatable {
  case blocked
  case proxy
  case direct
}

public struct MailHtmlLinkDecision: Equatable {
  public let allowed: Bool
  public let url: String
  public let scheme: String

  public init(allowed: Bool, url: String, scheme: String) {
    self.allowed = allowed
    self.url = url
    self.scheme = scheme
  }
}

public struct MailHtmlSecurityPolicy: Equatable {
  public static let defaultAllowedLinkSchemes: [String] = ["https", "http", "mailto", "tel"]

  public static let defaultBlockedRuleListJson: String =
    #"[{"trigger":{"url-filter":"^https?://.*"},"action":{"type":"block"}},{"trigger":{"url-filter":"^wss?://.*"},"action":{"type":"block"}},{"trigger":{"url-filter":"^ftp://.*"},"action":{"type":"block"}},{"trigger":{"url-filter":"^file://.*"},"action":{"type":"block"}},{"trigger":{"url-filter":"^blob:.*"},"action":{"type":"block"}}]"#

  public let mode: MailHtmlFirewallMode
  public let allowedLinkSchemes: [String]
  public let allowedProxyOrigin: String?
  public let allowedProxyPath: String?
  public let allowedProxyPrefix: String?
  public let allowDirectImages: Bool
  public let iosContentRuleListJson: String

  public init(
    mode: MailHtmlFirewallMode = .blocked,
    allowedLinkSchemes: [String] = MailHtmlSecurityPolicy.defaultAllowedLinkSchemes,
    allowedProxyOrigin: String? = nil,
    allowedProxyPath: String? = nil,
    allowedProxyPrefix: String? = nil,
    allowDirectImages: Bool = false,
    iosContentRuleListJson: String = MailHtmlSecurityPolicy.defaultBlockedRuleListJson
  ) {
    self.mode = mode
    self.allowedLinkSchemes = allowedLinkSchemes.map { $0.lowercased() }
    self.allowedProxyOrigin = allowedProxyOrigin
    self.allowedProxyPath = allowedProxyPath
    self.allowedProxyPrefix = allowedProxyPrefix
    self.allowDirectImages = allowDirectImages
    self.iosContentRuleListJson = iosContentRuleListJson.isEmpty
      ? MailHtmlSecurityPolicy.defaultBlockedRuleListJson
      : iosContentRuleListJson
  }

  public var ruleListIdentifier: String {
    let digest = SHA256.hash(data: Data(iosContentRuleListJson.utf8))
    let hex = digest.prefix(12).map { String(format: "%02x", $0) }.joined()
    return "outpost.mail.fw.\(hex)"
  }

  /// Validates a clicked link URL against the exact scheme allowlist provided by TypeScript.
  public func evaluateLink(_ url: URL?) -> MailHtmlLinkDecision {
    guard let url = url else {
      return MailHtmlLinkDecision(allowed: false, url: "", scheme: "")
    }
    let raw = url.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty, !raw.hasPrefix("#") else {
      return MailHtmlLinkDecision(allowed: false, url: raw, scheme: "")
    }
    guard let scheme = url.scheme?.lowercased(), !scheme.isEmpty else {
      return MailHtmlLinkDecision(allowed: false, url: raw, scheme: "")
    }
    guard allowedLinkSchemes.contains(scheme) else {
      return MailHtmlLinkDecision(allowed: false, url: raw, scheme: scheme)
    }

    if scheme == "http" || scheme == "https" {
      guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
            let host = components.host, !host.isEmpty,
            components.user == nil, components.password == nil else {
        return MailHtmlLinkDecision(allowed: false, url: raw, scheme: scheme)
      }
      return MailHtmlLinkDecision(allowed: true, url: url.absoluteString, scheme: scheme)
    }

    if scheme == "mailto" || scheme == "tel" {
      let remainder = String(raw.dropFirst(scheme.count + 1))
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard !remainder.isEmpty else {
        return MailHtmlLinkDecision(allowed: false, url: raw, scheme: scheme)
      }
      return MailHtmlLinkDecision(allowed: true, url: "\(scheme):\(remainder)", scheme: scheme)
    }

    return MailHtmlLinkDecision(allowed: false, url: raw, scheme: scheme)
  }
}

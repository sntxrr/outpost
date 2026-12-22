import Foundation

public enum ShareHandoffKind: String, Codable, Equatable, Sendable {
  case driveUpload = "drive_upload"
  case scratchpadAppend = "scratchpad_append"
  case newNote = "new_note"
  case quickTask = "quick_task"
  case mailCompose = "mail_compose"
  case openWorkspaceUrl = "open_workspace_url"
  case webcalSubscribe = "webcal_subscribe"
  case importIcs = "import_ics"
  case importVcf = "import_vcf"
}

public struct ShareInputFile: Equatable, Sendable {
  public let url: URL
  public let fileName: String
  public let mimeType: String?
  public let utTypeIdentifier: String?
  public let byteSize: Int64?
  public let isImage: Bool
  public let isVideo: Bool

  public init(
    url: URL,
    fileName: String,
    mimeType: String? = nil,
    utTypeIdentifier: String? = nil,
    byteSize: Int64? = nil,
    isImage: Bool = false,
    isVideo: Bool = false
  ) {
    self.url = url
    self.fileName = fileName
    self.mimeType = mimeType
    self.utTypeIdentifier = utTypeIdentifier
    self.byteSize = byteSize
    self.isImage = isImage
    self.isVideo = isVideo
  }

  public var isIcsFile: Bool {
    let ext = (fileName as NSString).pathExtension.lowercased()
    if ext == "ics" { return true }
    if let mime = mimeType?.lowercased(), mime == "text/calendar" || mime.hasPrefix("text/calendar;") {
      return true
    }
    if let uti = utTypeIdentifier?.lowercased(),
       uti == "public.calendar-event" || uti == "com.apple.ical.ics" {
      return true
    }
    return false
  }

  public var isVcfFile: Bool {
    let ext = (fileName as NSString).pathExtension.lowercased()
    if ext == "vcf" || ext == "vcard" { return true }
    if let mime = mimeType?.lowercased(),
       mime == "text/vcard" || mime == "text/x-vcard" || mime.hasPrefix("text/vcard;") || mime.hasPrefix("text/x-vcard;") {
      return true
    }
    if let uti = utTypeIdentifier?.lowercased(), uti == "public.vcard" {
      return true
    }
    return false
  }
}

public struct ShareInput: Equatable, Sendable {
  public let files: [ShareInputFile]
  public let urls: [URL]
  public let plainText: String?
  public let subject: String?

  public init(
    files: [ShareInputFile] = [],
    urls: [URL] = [],
    plainText: String? = nil,
    subject: String? = nil
  ) {
    self.files = files
    self.urls = urls
    let trimmedText = plainText?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.plainText = (trimmedText?.isEmpty == false) ? trimmedText : nil
    let trimmedSubject = subject?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.subject = (trimmedSubject?.isEmpty == false) ? trimmedSubject : nil
  }

  public var hasFiles: Bool {
    !files.isEmpty
  }

  public var hasTextOrURL: Bool {
    plainText != nil || !urls.isEmpty
  }

  public var primaryWebcalURL: URL? {
    urls.first(where: { ShareURLClassifier.isWebcalURL($0) })
  }

  public var primaryIcsFile: ShareInputFile? {
    files.first(where: \.isIcsFile)
  }

  public var primaryVcfFile: ShareInputFile? {
    files.first(where: \.isVcfFile)
  }

  /// Composes default Markdown/plain text from shared URL(s) and plain text for
  /// Scratchpad, New Note, Quick-add Task, and Draft in Mail.
  public var defaultTextBody: String {
    let urlStrings = urls.map(\.absoluteString)
    switch (plainText, urlStrings.isEmpty) {
    case (let text?, true):
      return text
    case (nil, false):
      return urlStrings.joined(separator: "\n")
    case (let text?, false):
      let missingURLs = urlStrings.filter { !text.contains($0) }
      if missingURLs.isEmpty {
        return text
      }
      return ([text] + missingURLs).joined(separator: "\n\n")
    case (nil, true):
      return ""
    }
  }

  public var defaultTitle: String {
    if let subject, !subject.isEmpty {
      return subject
    }
    if let text = plainText {
      let firstLine = text.split(whereSeparator: \.isNewline).first.map(String.init)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if !firstLine.isEmpty {
        return String(firstLine.prefix(120))
      }
    }
    if let firstURL = urls.first {
      return firstURL.host ?? firstURL.absoluteString
    }
    return "Shared Item"
  }
}

public struct ShareDestination: Equatable, Sendable, Identifiable {
  public let kind: ShareHandoffKind
  public let title: String
  public let subtitle: String?
  public let promoted: Bool

  public var id: String { kind.rawValue }

  public init(
    kind: ShareHandoffKind,
    title: String,
    subtitle: String? = nil,
    promoted: Bool = false
  ) {
    self.kind = kind
    self.title = title
    self.subtitle = subtitle
    self.promoted = promoted
  }
}

public struct ShareSignedOutPrompt: Equatable, Sendable {
  public let message: String
  public let actionTitle: String
  public let openAppURL: URL

  public init(message: String, actionTitle: String, openAppURL: URL) {
    self.message = message
    self.actionTitle = actionTitle
    self.openAppURL = openAppURL
  }
}

public enum ShareURLClassifier {
  private static let excludedFirstSegments: Set<String> = [
    "s", "login", "setup", "oauth", "api",
  ]

  private static let workspaceFirstSegments: Set<String> = [
    "mail", "email", "contacts", "address-books", "calendar", "tasks", "notes", "drive",
  ]

  public static func normalizeOrigin(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
          let components = URLComponents(string: trimmed),
          components.user == nil,
          components.password == nil,
          let scheme = components.scheme?.lowercased(),
          let host = components.host?.lowercased(),
          !host.isEmpty else {
      return nil
    }

    let allowedScheme: Bool
    if scheme == "https" {
      allowedScheme = true
    } else if scheme == "http" {
      allowedScheme = host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1" || host == "::1"
    } else {
      allowedScheme = false
    }
    guard allowedScheme else { return nil }

    let defaultPort = (scheme == "https") ? 443 : 80
    let formattedHost = host.contains(":") ? "[\(host)]" : host
    if let port = components.port, port != defaultPort {
      return "\(scheme)://\(formattedHost):\(port)"
    }
    return "\(scheme)://\(formattedHost)"
  }

  public static func isWebcalURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased() else { return false }
    return scheme == "webcal" || scheme == "webcals"
  }

  /// Returns the Workspace path + query (e.g. `"/tasks/tsk_42?view=board"`) if `url`
  /// shares the exact origin of `signedInInstanceUrl` and points to an authenticated
  /// Workspace route (never `/s/<token>`, `/login`, `/setup`, `/oauth/*`, or `/api/*`).
  public static func promotedWorkspacePath(
    for url: URL,
    signedInInstanceUrl: String
  ) -> String? {
    guard let expectedOrigin = normalizeOrigin(signedInInstanceUrl),
          let urlOrigin = normalizeOrigin(url.absoluteString),
          urlOrigin == expectedOrigin,
          let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      return nil
    }

    let rawPath = components.path
    let segments = rawPath.split(separator: "/", omittingEmptySubsequences: true)
      .map { $0.lowercased() }

    if let first = segments.first {
      if excludedFirstSegments.contains(first) {
        return nil
      }
      guard workspaceFirstSegments.contains(first) else {
        return nil
      }
    }

    let normalizedPath = rawPath.isEmpty ? "/" : rawPath
    if let query = components.percentEncodedQuery, !query.isEmpty {
      return "\(normalizedPath)?\(query)"
    }
    return normalizedPath
  }

  public static func destinations(
    for input: ShareInput,
    signedInInstanceUrl: String
  ) -> [ShareDestination] {
    var result: [ShareDestination] = []

    // 1. Promoted "Open in Outpost" at top when shared URL matches signed-in Instance Workspace route.
    if let matchedURL = input.urls.first(where: {
      promotedWorkspacePath(for: $0, signedInInstanceUrl: signedInInstanceUrl) != nil
    }) {
      result.append(
        ShareDestination(
          kind: .openWorkspaceUrl,
          title: "Open in Outpost",
          subtitle: matchedURL.host,
          promoted: true
        )
      )
    }

    // 2. Promoted "Subscribe to Calendar" for webcal:// or webcals:// URLs.
    if let webcal = input.primaryWebcalURL {
      result.append(
        ShareDestination(
          kind: .webcalSubscribe,
          title: "Subscribe to Calendar",
          subtitle: webcal.host,
          promoted: true
        )
      )
    }

    // 3. Promoted .ics / .vcf import sheets.
    if let ics = input.primaryIcsFile {
      result.append(
        ShareDestination(
          kind: .importIcs,
          title: "Import to Calendar",
          subtitle: ics.fileName,
          promoted: true
        )
      )
    }
    if let vcf = input.primaryVcfFile {
      result.append(
        ShareDestination(
          kind: .importVcf,
          title: "Import to Contacts",
          subtitle: vcf.fileName,
          promoted: true
        )
      )
    }

    // 4. File / photo / video destinations: Upload to Drive & Attach in Mail.
    if input.hasFiles {
      result.append(
        ShareDestination(
          kind: .driveUpload,
          title: "Upload to Drive",
          subtitle: input.files.count == 1 ? input.files[0].fileName : "\(input.files.count) files"
        )
      )
    }

    // 5. Text & URL inline destinations: Append to Scratchpad, New Note, Quick-add Task.
    if input.hasTextOrURL {
      result.append(
        ShareDestination(
          kind: .scratchpadAppend,
          title: "Append to Scratchpad"
        )
      )
      result.append(
        ShareDestination(
          kind: .newNote,
          title: "New Note"
        )
      )
      result.append(
        ShareDestination(
          kind: .quickTask,
          title: "Quick-add Task",
          subtitle: "Inbox"
        )
      )
    }

    // 6. Mail destination (Attach in Mail for files, Draft in Mail for text/URLs).
    if input.hasFiles || input.hasTextOrURL {
      result.append(
        ShareDestination(
          kind: .mailCompose,
          title: input.hasFiles ? "Attach in Mail" : "Draft in Mail"
        )
      )
    }

    return result
  }
}

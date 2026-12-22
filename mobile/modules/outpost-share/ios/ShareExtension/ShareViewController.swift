import Foundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

#if canImport(OutpostShareCore)
import OutpostShareCore
#elseif canImport(OutpostShare)
import OutpostShare
#endif

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

#if canImport(OutpostTusCore)
import OutpostTusCore
#elseif canImport(OutpostTus)
import OutpostTus
#endif

@objc private protocol ShareExtensionURLOpener: AnyObject {
  @objc(openURL:options:completionHandler:)
  optional func open(
    _ url: URL,
    options: [UIApplication.OpenExternalURLOptionsKey: Any],
    completionHandler: ((Bool) -> Void)?
  )
}

#if canImport(OutpostTus)
/// Bridges `ShareDriveUploader` onto `OutpostTransferManager.forExtension(process: .shareExtension)`
/// so Drive uploads start immediately as background `tus` transfers in App Group storage
/// (`collision=keep_both`) without booting React Native or opening app SQLite databases.
private final class OutpostTusShareDriveUploader: ShareDriveUploader, @unchecked Sendable {
  private let manager: OutpostTransferManager

  init(bundle: Bundle = .main) {
    self.manager = OutpostTransferManager.forExtension(process: .shareExtension, bundle: bundle)
  }

  func startBackgroundUpload(_ request: ShareDriveUploadRequest) throws {
    let tusRequest = UploadRequest(
      transferId: request.transferId,
      instanceUrl: request.instanceUrl,
      sourceUri: request.sourceURL.absoluteString,
      fileName: request.fileName,
      parentId: request.parentId,
      byteSize: request.byteSize,
      chunkSizeBytes: request.chunkSizeBytes,
      collision: request.collision,
      ifMatch: nil,
      idempotencyKey: request.idempotencyKey,
      requiresUnmeteredNetwork: request.requiresUnmeteredNetwork,
      protocolRevision: request.protocolRevision
    )
    try manager.startUpload(tusRequest)
  }
}
#endif

/// Pure-Swift iOS Share Extension (`OutpostShareExtension` / `OutpostDevShareExtension`).
///
/// Copied automatically into the Share Extension Xcode target by
/// `mobile/plugins/with-outpost-identity.js`
/// (`NSExtensionPrincipalClass = $(PRODUCT_MODULE_NAME).ShareViewController`).
/// Zero React Native, zero Hermes, zero ExpoModulesCore, and zero app SQLite access
/// (`ADR-0035` / `ADR-0036`).
public final class ShareViewController: UIViewController {
  private let coordinator: ShareExtensionCoordinator
  private let tempExtractionDir: URL
  private var hostingController: UIHostingController<ShareRootView>?

  public override init(nibName nibNameOrNil: String?, bundle nibBundleOrNil: Bundle?) {
    #if canImport(OutpostTus)
    let uploader: ShareDriveUploader = OutpostTusShareDriveUploader(bundle: .main)
    #else
    let uploader: ShareDriveUploader = UnavailableDriveUploader()
    #endif
    self.coordinator = ShareExtensionCoordinator.fromBundle(.main, driveUploader: uploader)
    self.tempExtractionDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-share-extract-\(UUID().uuidString)", isDirectory: true)
    super.init(nibName: nibNameOrNil, bundle: nibBundleOrNil)
  }

  @available(*, unavailable)
  public required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported for ShareViewController")
  }

  deinit {
    try? FileManager.default.removeItem(at: tempExtractionDir)
  }

  public override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemGroupedBackground

    let viewModel = ShareSheetViewModel(
      coordinator: coordinator,
      onOpenMainApp: { [weak self] url in
        self?.openMainAppAndDismiss(url: url)
      },
      onDismiss: { [weak self] in
        self?.finishExtension()
      }
    )

    let rootView = ShareRootView(viewModel: viewModel)
    let host = UIHostingController(rootView: rootView)
    addChild(host)
    host.view.translatesAutoresizingMaskIntoConstraints = false
    host.view.backgroundColor = .clear
    view.addSubview(host.view)
    NSLayoutConstraint.activate([
      host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      host.view.topAnchor.constraint(equalTo: view.topAnchor),
      host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
    host.didMove(toParent: self)
    self.hostingController = host

    extractExtensionInput { [weak viewModel] input in
      DispatchQueue.main.async {
        viewModel?.load(input: input)
      }
    }
  }

  private func finishExtension() {
    try? FileManager.default.removeItem(at: tempExtractionDir)
    extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
  }

  private func openMainAppAndDismiss(url: URL) {
    var responder: UIResponder? = self
    while let current = responder {
      if let opener = current as AnyObject as? ShareExtensionURLOpener,
         opener.open != nil {
        opener.open?(url, options: [:]) { [weak self] _ in
          DispatchQueue.main.async {
            self?.finishExtension()
          }
        }
        return
      }
      responder = current.next
    }
    // Fallback if responder chain did not expose an opener (e.g. simulator edge cases).
    extensionContext?.open(url) { [weak self] _ in
      DispatchQueue.main.async {
        self?.finishExtension()
      }
    }
  }

  // MARK: - NSExtensionItem extraction (streamed to disk, never loading large files in RAM)

  private func extractExtensionInput(completion: @escaping @Sendable (ShareInput) -> Void) {
    let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
    let extractionDir = tempExtractionDir
    let subject = items.compactMap { item -> String? in
      let title = item.attributedTitle?.string.trimmingCharacters(in: .whitespacesAndNewlines)
      return (title?.isEmpty == false) ? title : nil
    }.first

    let providers = items.flatMap { $0.attachments ?? [] }
    if providers.isEmpty {
      let fallbackText = items
        .compactMap { $0.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
        .joined(separator: "\n")
      completion(ShareInput(plainText: fallbackText.isEmpty ? nil : fallbackText, subject: subject))
      return
    }

    try? FileManager.default.createDirectory(at: extractionDir, withIntermediateDirectories: true)

    let group = DispatchGroup()
    let collectorLock = NSLock()
    var files: [ShareInputFile] = []
    var urls: [URL] = []
    var textParts: [String] = []

    for (index, provider) in providers.enumerated() {
      if let fileTypeId = Self.preferredFileTypeIdentifier(for: provider) {
        group.enter()
        provider.loadFileRepresentation(forTypeIdentifier: fileTypeId) { tempURL, _ in
          defer { group.leave() }
          guard let tempURL else { return }
          let utType = UTType(fileTypeId)
          let suggestedName = provider.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines)
          let fileName = Self.resolveFileName(
            suggestedName: suggestedName,
            tempURL: tempURL,
            utType: utType,
            index: index
          )
          let itemDir = extractionDir.appendingPathComponent("item-\(index)", isDirectory: true)
          try? FileManager.default.createDirectory(at: itemDir, withIntermediateDirectories: true)
          let copiedURL = itemDir.appendingPathComponent(fileName, isDirectory: false)
          try? FileManager.default.removeItem(at: copiedURL)
          guard (try? FileManager.default.copyItem(at: tempURL, to: copiedURL)) != nil else {
            return
          }
          let byteSize = (try? FileManager.default.attributesOfItem(atPath: copiedURL.path)[.size] as? NSNumber)?.int64Value
          let inputFile = ShareInputFile(
            url: copiedURL,
            fileName: fileName,
            mimeType: utType?.preferredMIMEType,
            utTypeIdentifier: fileTypeId,
            byteSize: byteSize,
            isImage: utType?.conforms(to: .image) ?? false,
            isVideo: utType?.conforms(to: .movie) ?? false
          )
          collectorLock.lock()
          files.append(inputFile)
          collectorLock.unlock()
        }
      } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
        group.enter()
        provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
          defer { group.leave() }
          let extractedURL: URL?
          if let url = item as? URL {
            extractedURL = url
          } else if let str = item as? String {
            extractedURL = URL(string: str.trimmingCharacters(in: .whitespacesAndNewlines))
          } else if let data = item as? Data, let str = String(data: data, encoding: .utf8) {
            extractedURL = URL(string: str.trimmingCharacters(in: .whitespacesAndNewlines))
          } else {
            extractedURL = nil
          }
          guard let extractedURL else { return }
          if extractedURL.isFileURL {
            let itemDir = extractionDir.appendingPathComponent("url-\(index)", isDirectory: true)
            try? FileManager.default.createDirectory(at: itemDir, withIntermediateDirectories: true)
            let fileName = ShareHandoffWriter.sanitizeFileName(extractedURL.lastPathComponent)
            let copiedURL = itemDir.appendingPathComponent(fileName, isDirectory: false)
            let didAccess = extractedURL.startAccessingSecurityScopedResource()
            defer { if didAccess { extractedURL.stopAccessingSecurityScopedResource() } }
            if (try? FileManager.default.copyItem(at: extractedURL, to: copiedURL)) != nil {
              let byteSize = (try? FileManager.default.attributesOfItem(atPath: copiedURL.path)[.size] as? NSNumber)?.int64Value
              let extType = UTType(filenameExtension: copiedURL.pathExtension)
              collectorLock.lock()
              files.append(
                ShareInputFile(
                  url: copiedURL,
                  fileName: fileName,
                  mimeType: extType?.preferredMIMEType,
                  utTypeIdentifier: extType?.identifier,
                  byteSize: byteSize,
                  isImage: extType?.conforms(to: .image) ?? false,
                  isVideo: extType?.conforms(to: .movie) ?? false
                )
              )
              collectorLock.unlock()
            }
          } else {
            collectorLock.lock()
            urls.append(extractedURL)
            collectorLock.unlock()
          }
        }
      } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
        group.enter()
        provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
          defer { group.leave() }
          let extractedText: String?
          if let text = item as? String {
            extractedText = text
          } else if let data = item as? Data {
            extractedText = String(data: data, encoding: .utf8)
          } else {
            extractedText = nil
          }
          guard let trimmed = extractedText?.trimmingCharacters(in: .whitespacesAndNewlines),
                !trimmed.isEmpty else { return }
          collectorLock.lock()
          if let parsedURL = URL(string: trimmed),
             let scheme = parsedURL.scheme?.lowercased(),
             scheme == "https" || scheme == "http" || scheme == "webcal" || scheme == "webcals",
             parsedURL.host != nil,
             !trimmed.contains(where: \.isWhitespace) {
            urls.append(parsedURL)
          } else {
            textParts.append(trimmed)
          }
          collectorLock.unlock()
        }
      }
    }

    group.notify(queue: DispatchQueue.global(qos: .userInitiated)) {
      collectorLock.lock()
      let collectedFiles = files
      let collectedURLs = urls
      let collectedText = textParts.isEmpty ? nil : textParts.joined(separator: "\n")
      collectorLock.unlock()

      completion(
        ShareInput(
          files: collectedFiles,
          urls: collectedURLs,
          plainText: collectedText,
          subject: subject
        )
      )
    }
  }

  private static func preferredFileTypeIdentifier(for provider: NSItemProvider) -> String? {
    let prioritizedTypes: [String] = [
      "com.apple.ical.ics",
      UTType.calendarEvent.identifier,
      UTType.vCard.identifier,
      UTType.pdf.identifier,
      UTType.movie.identifier,
      UTType.image.identifier,
      UTType.fileURL.identifier,
    ]
    for typeId in prioritizedTypes {
      if provider.hasItemConformingToTypeIdentifier(typeId) {
        return typeId
      }
    }
    // Generic binary files (not plain text or web URLs).
    if provider.hasItemConformingToTypeIdentifier(UTType.data.identifier),
       !provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
       !provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
      return provider.registeredTypeIdentifiers.first ?? UTType.data.identifier
    }
    return nil
  }

  private static func resolveFileName(
    suggestedName: String?,
    tempURL: URL,
    utType: UTType?,
    index: Int
  ) -> String {
    let tempLeaf = tempURL.lastPathComponent
    var candidate: String
    if let suggestedName, !suggestedName.isEmpty {
      candidate = suggestedName
    } else if !tempLeaf.isEmpty {
      candidate = tempLeaf
    } else {
      candidate = "shared-item-\(index + 1)"
    }
    if (candidate as NSString).pathExtension.isEmpty {
      let ext = tempURL.pathExtension.isEmpty ? utType?.preferredFilenameExtension : tempURL.pathExtension
      if let ext, !ext.isEmpty {
        candidate = "\(candidate).\(ext)"
      }
    }
    return ShareHandoffWriter.sanitizeFileName(candidate)
  }
}

// MARK: - SwiftUI Share Sheet ViewModel & Views

private enum ShareSheetPage: Equatable {
  case destinations
  case drivePicker
  case scratchpad
  case newNote
  case quickTask
}

private final class ShareSheetViewModel: ObservableObject, @unchecked Sendable {
  @Published var isLoading = true
  @Published var signedOutPrompt: ShareSignedOutPrompt?
  @Published var session: ShareSession?
  @Published var page: ShareSheetPage = .destinations
  @Published var folderPickerState: DriveFolderPickerState?
  @Published var isSubmitting = false
  @Published var statusBanner: String?
  @Published var errorMessage: String?

  // Inline composer drafts
  @Published var scratchpadText: String = ""
  @Published var noteTitle: String = ""
  @Published var noteContent: String = ""
  @Published var taskTitle: String = ""
  @Published var taskDescription: String = ""

  private let coordinator: ShareExtensionCoordinator
  private let onOpenMainApp: (URL) -> Void
  private let onDismiss: () -> Void

  init(
    coordinator: ShareExtensionCoordinator,
    onOpenMainApp: @escaping (URL) -> Void,
    onDismiss: @escaping () -> Void
  ) {
    self.coordinator = coordinator
    self.onOpenMainApp = onOpenMainApp
    self.onDismiss = onDismiss
  }

  func load(input: ShareInput) {
    isLoading = false
    switch coordinator.prepareSession(for: input) {
    case .signedOut(let prompt):
      self.signedOutPrompt = prompt
      self.session = nil
    case .ready(let readySession):
      self.signedOutPrompt = nil
      self.session = readySession
      self.folderPickerState = readySession.driveFolderPicker.state
      self.scratchpadText = readySession.input.defaultTextBody
      self.noteTitle = readySession.input.defaultTitle
      self.noteContent = readySession.input.defaultTextBody
      self.taskTitle = readySession.input.defaultTitle
      self.taskDescription = readySession.input.urls.first?.absoluteString ?? ""
    }
  }

  func cancel() {
    onDismiss()
  }

  func openOutpostWhenSignedOut() {
    guard let url = signedOutPrompt?.openAppURL else {
      onDismiss()
      return
    }
    onOpenMainApp(url)
  }

  func selectDestination(_ destination: ShareDestination) {
    errorMessage = nil
    switch destination.kind {
    case .openWorkspaceUrl:
      performAction { session in try self.coordinator.handoffOpenWorkspaceURL(session: session) }
    case .webcalSubscribe:
      performAction { session in try self.coordinator.handoffWebcalSubscribe(session: session) }
    case .importIcs:
      performAction { session in try self.coordinator.handoffImportIcs(session: session) }
    case .importVcf:
      performAction { session in try self.coordinator.handoffImportVcf(session: session) }
    case .mailCompose:
      performAction { session in try self.coordinator.handoffToMailCompose(session: session) }
    case .driveUpload:
      if let session {
        folderPickerState = session.driveFolderPicker.state
      }
      page = .drivePicker
    case .scratchpadAppend:
      page = .scratchpad
    case .newNote:
      page = .newNote
    case .quickTask:
      page = .quickTask
    }
  }

  func selectDriveFolder(id: String?) {
    guard let session else { return }
    session.driveFolderPicker.selectFolder(id: id)
    folderPickerState = session.driveFolderPicker.state
  }

  func unlockDriveFolders() {
    guard let session else { return }
    errorMessage = nil
    session.driveFolderPicker.unlock { [weak self] unlocked in
      DispatchQueue.main.async {
        guard let self else { return }
        self.folderPickerState = session.driveFolderPicker.state
        if !unlocked {
          self.errorMessage = "Could not unlock. You can still save to Drive (root)."
        }
      }
    }
  }

  func submitDriveUpload() {
    performAction { session in try self.coordinator.uploadToDrive(session: session) }
  }

  func submitScratchpad() {
    let text = scratchpadText
    performAction { session in try self.coordinator.appendToScratchpad(session: session, text: text) }
  }

  func submitNewNote() {
    let title = noteTitle
    let content = noteContent
    performAction { session in
      try self.coordinator.createNewNote(session: session, title: title, content: content)
    }
  }

  func submitQuickTask() {
    let title = taskTitle
    let desc = taskDescription
    performAction { session in
      try self.coordinator.createQuickTask(session: session, title: title, description: desc)
    }
  }

  private func performAction(_ work: @escaping (ShareSession) throws -> ShareActionOutcome) {
    guard let session, !isSubmitting else { return }
    isSubmitting = true
    errorMessage = nil
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self else { return }
      do {
        let outcome = try work(session)
        DispatchQueue.main.async {
          self.isSubmitting = false
          switch outcome {
          case .dismissImmediately:
            self.onDismiss()
          case .openMainApp(let url):
            self.onOpenMainApp(url)
          case .completedOnline(let message), .savedOffline(let message):
            self.statusBanner = message
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
              self.onDismiss()
            }
          }
        }
      } catch {
        DispatchQueue.main.async {
          self.isSubmitting = false
          self.errorMessage = error.localizedDescription
        }
      }
    }
  }
}

private struct ShareRootView: View {
  @ObservedObject var viewModel: ShareSheetViewModel

  var body: some View {
    NavigationStack {
      Group {
        if viewModel.isLoading {
          ProgressView("Preparing…")
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let prompt = viewModel.signedOutPrompt {
          signedOutView(prompt: prompt)
        } else if let statusBanner = viewModel.statusBanner {
          statusConfirmationView(message: statusBanner)
        } else if let session = viewModel.session {
          readyContent(session: session)
        } else {
          Text("Nothing to share.")
            .foregroundStyle(.secondary)
        }
      }
      .navigationTitle(navigationTitle)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          if viewModel.page == .destinations {
            Button("Cancel") { viewModel.cancel() }
          } else {
            Button("Back") {
              viewModel.errorMessage = nil
              viewModel.page = .destinations
            }
          }
        }
      }
    }
  }

  private var navigationTitle: String {
    switch viewModel.page {
    case .destinations: return "Outpost"
    case .drivePicker: return "Upload to Drive"
    case .scratchpad: return "Scratchpad"
    case .newNote: return "New Note"
    case .quickTask: return "Quick-add Task"
    }
  }

  private func signedOutView(prompt: ShareSignedOutPrompt) -> some View {
    VStack(spacing: 16) {
      Image(systemName: "person.crop.circle.badge.exclamationmark")
        .font(.system(size: 40))
        .foregroundStyle(.secondary)
      Text(prompt.message)
        .font(.headline)
        .multilineTextAlignment(.center)
      Button(prompt.actionTitle) {
        viewModel.openOutpostWhenSignedOut()
      }
      .buttonStyle(.borderedProminent)
    }
    .padding(24)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func statusConfirmationView(message: String) -> some View {
    VStack(spacing: 12) {
      Image(systemName: "checkmark.circle.fill")
        .font(.system(size: 42))
        .foregroundStyle(.green)
      Text(message)
        .font(.headline)
        .multilineTextAlignment(.center)
    }
    .padding(24)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  @ViewBuilder
  private func readyContent(session: ShareSession) -> some View {
    switch viewModel.page {
    case .destinations:
      destinationsList(session: session)
    case .drivePicker:
      drivePickerView(session: session)
    case .scratchpad:
      scratchpadComposerView()
    case .newNote:
      newNoteComposerView()
    case .quickTask:
      quickTaskComposerView()
    }
  }

  private func destinationsList(session: ShareSession) -> some View {
    List {
      if let errorMessage = viewModel.errorMessage {
        Section {
          Text(errorMessage)
            .font(.footnote)
            .foregroundStyle(.red)
        }
      }

      if session.destinations.isEmpty {
        Section {
          Text("This shared item type is not supported.")
            .foregroundStyle(.secondary)
        }
      } else {
        Section {
          ForEach(session.destinations) { destination in
            Button {
              viewModel.selectDestination(destination)
            } label: {
              HStack(spacing: 12) {
                Image(systemName: iconName(for: destination.kind))
                  .frame(width: 24)
                  .foregroundStyle(destination.promoted ? Color.accentColor : Color.primary)
                VStack(alignment: .leading, spacing: 2) {
                  Text(destination.title)
                    .font(destination.promoted ? .headline : .body)
                    .foregroundStyle(.primary)
                  if let subtitle = destination.subtitle {
                    Text(subtitle)
                      .font(.caption)
                      .foregroundStyle(.secondary)
                      .lineLimit(1)
                  }
                }
                Spacer()
                if viewModel.isSubmitting {
                  ProgressView()
                } else {
                  Image(systemName: "chevron.right")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                }
              }
            }
            .disabled(viewModel.isSubmitting)
          }
        }
      }
    }
  }

  private func drivePickerView(session: ShareSession) -> some View {
    let pickerState = viewModel.folderPickerState ?? session.driveFolderPicker.state
    return List {
      if let errorMessage = viewModel.errorMessage {
        Section {
          Text(errorMessage)
            .font(.footnote)
            .foregroundStyle(.red)
        }
      }

      if pickerState.requiresUnlockToBrowseFolders {
        Section {
          Button {
            viewModel.submitDriveUpload()
          } label: {
            Label(pickerState.primaryActionTitle, systemImage: "icloud.and.arrow.up")
              .font(.headline)
          }
          .disabled(viewModel.isSubmitting)

          Button {
            viewModel.unlockDriveFolders()
          } label: {
            Label("Unlock to choose folder", systemImage: "lock.shield")
          }
          .disabled(viewModel.isSubmitting)
        } footer: {
          Text("App Lock hides your Drive folder names until you unlock with Face ID, Touch ID, or passcode.")
        }
      } else {
        Section("Destination Folder") {
          Button {
            viewModel.selectDriveFolder(id: nil)
          } label: {
            HStack {
              Label(DriveFolderPickerState.rootDisplayName, systemImage: "folder")
                .foregroundStyle(.primary)
              Spacer()
              if pickerState.selectedFolderId == nil {
                Image(systemName: "checkmark")
                  .foregroundStyle(Color.accentColor)
              }
            }
          }

          ForEach(pickerState.visibleFolders, id: \.id) { folder in
            Button {
              viewModel.selectDriveFolder(id: folder.id)
            } label: {
              HStack {
                VStack(alignment: .leading, spacing: 2) {
                  Text(folder.name)
                    .foregroundStyle(.primary)
                  if let path = folder.path, path != folder.name {
                    Text(path)
                      .font(.caption)
                      .foregroundStyle(.secondary)
                      .lineLimit(1)
                  }
                }
                Spacer()
                if pickerState.selectedFolderId == folder.id {
                  Image(systemName: "checkmark")
                    .foregroundStyle(Color.accentColor)
                }
              }
            }
          }
        }

        Section {
          Button {
            viewModel.submitDriveUpload()
          } label: {
            HStack {
              Spacer()
              if viewModel.isSubmitting {
                ProgressView()
              } else {
                Text(pickerState.primaryActionTitle)
                  .font(.headline)
              }
              Spacer()
            }
          }
          .disabled(viewModel.isSubmitting)
        }
      }
    }
  }

  private func scratchpadComposerView() -> some View {
    Form {
      if let errorMessage = viewModel.errorMessage {
        Section {
          Text(errorMessage).font(.footnote).foregroundStyle(.red)
        }
      }
      Section("Append to Scratchpad") {
        TextEditor(text: $viewModel.scratchpadText)
          .frame(minHeight: 140)
      }
      Section {
        Button {
          viewModel.submitScratchpad()
        } label: {
          HStack {
            Spacer()
            if viewModel.isSubmitting {
              ProgressView()
            } else {
              Text("Append to Scratchpad").font(.headline)
            }
            Spacer()
          }
        }
        .disabled(
          viewModel.isSubmitting ||
          viewModel.scratchpadText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
      }
    }
  }

  private func newNoteComposerView() -> some View {
    Form {
      if let errorMessage = viewModel.errorMessage {
        Section {
          Text(errorMessage).font(.footnote).foregroundStyle(.red)
        }
      }
      Section("Title") {
        TextField("Note title", text: $viewModel.noteTitle)
      }
      Section("Content") {
        TextEditor(text: $viewModel.noteContent)
          .frame(minHeight: 140)
      }
      Section {
        Button {
          viewModel.submitNewNote()
        } label: {
          HStack {
            Spacer()
            if viewModel.isSubmitting {
              ProgressView()
            } else {
              Text("Create Note").font(.headline)
            }
            Spacer()
          }
        }
        .disabled(
          viewModel.isSubmitting ||
          (viewModel.noteTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
           viewModel.noteContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        )
      }
    }
  }

  private func quickTaskComposerView() -> some View {
    Form {
      if let errorMessage = viewModel.errorMessage {
        Section {
          Text(errorMessage).font(.footnote).foregroundStyle(.red)
        }
      }
      Section("Task (Inbox)") {
        TextField("Task title", text: $viewModel.taskTitle)
        TextField("Notes (optional)", text: $viewModel.taskDescription, axis: .vertical)
          .lineLimit(3...6)
      }
      Section {
        Button {
          viewModel.submitQuickTask()
        } label: {
          HStack {
            Spacer()
            if viewModel.isSubmitting {
              ProgressView()
            } else {
              Text("Add Task").font(.headline)
            }
            Spacer()
          }
        }
        .disabled(
          viewModel.isSubmitting ||
          viewModel.taskTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
      }
    }
  }

  private func iconName(for kind: ShareHandoffKind) -> String {
    switch kind {
    case .openWorkspaceUrl: return "arrow.up.forward.app"
    case .webcalSubscribe: return "calendar.badge.plus"
    case .importIcs: return "calendar.badge.plus"
    case .importVcf: return "person.crop.circle.badge.plus"
    case .driveUpload: return "icloud.and.arrow.up"
    case .scratchpadAppend: return "note.text.badge.plus"
    case .newNote: return "doc.text"
    case .quickTask: return "checkmark.circle"
    case .mailCompose: return "envelope"
    }
  }
}

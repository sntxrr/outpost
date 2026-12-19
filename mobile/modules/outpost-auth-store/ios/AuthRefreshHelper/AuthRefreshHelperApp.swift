import Foundation
import OutpostAuthStore
import UIKit

/// Test-only iOS helper target wired directly to `OutpostAuthStore/Core`
/// (zero React Native / ExpoModulesCore runtime, per ADR-0035).
///
/// Used in W0-B6b (#1048) to trigger concurrent two-process token refreshes
/// against the shared standard Keychain access group and App Group file lock
/// while the main Outpost Dev app refreshes at the same time.
@main
final class OutpostAuthRefreshHelperAppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    return true
  }

  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    return UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
  }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    let window = UIWindow(windowScene: windowScene)
    window.rootViewController = UINavigationController(
      rootViewController: AuthRefreshHelperViewController()
    )
    window.makeKeyAndVisible()
    self.window = window
  }
}

final class AuthRefreshHelperViewController: UIViewController {
  private let store = OutpostAuthStoreCore.fromBundle()
  private let workQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.helper.refresh",
    qos: .userInitiated,
    attributes: .concurrent
  )

  private let statusLabel = UILabel()
  private let logView = UITextView()
  private let refreshButton = UIButton(type: .system)
  private let burstButton = UIButton(type: .system)
  private let reloadButton = UIButton(type: .system)

  override func viewDidLoad() {
    super.viewDidLoad()
    title = "Auth Refresh Helper"
    view.backgroundColor = .systemBackground

    statusLabel.numberOfLines = 0
    statusLabel.font = .monospacedSystemFont(ofSize: 13, weight: .regular)

    refreshButton.setTitle("Force Refresh (1x)", for: .normal)
    refreshButton.addTarget(self, action: #selector(handleSingleRefresh), for: .touchUpInside)

    burstButton.setTitle("Concurrent Burst (5x)", for: .normal)
    burstButton.addTarget(self, action: #selector(handleBurstRefresh), for: .touchUpInside)

    reloadButton.setTitle("Reload Shared State", for: .normal)
    reloadButton.addTarget(self, action: #selector(handleReloadStatus), for: .touchUpInside)

    logView.isEditable = false
    logView.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
    logView.layer.borderWidth = 1
    logView.layer.borderColor = UIColor.separator.cgColor
    logView.layer.cornerRadius = 8

    let buttonRow = UIStackView(arrangedSubviews: [refreshButton, burstButton, reloadButton])
    buttonRow.axis = .vertical
    buttonRow.spacing = 8

    let stack = UIStackView(arrangedSubviews: [statusLabel, buttonRow, logView])
    stack.axis = .vertical
    stack.spacing = 12
    stack.translatesAutoresizingMaskIntoConstraints = false

    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16),
      stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
      stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
      stack.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -16),
    ])

    refreshStatusDisplay()
  }

  @objc private func handleReloadStatus() {
    refreshStatusDisplay()
  }

  @objc private func handleSingleRefresh() {
    runRefreshTask(label: "single", staleAccessToken: nil)
  }

  @objc private func handleBurstRefresh() {
    appendLog("Starting 5 concurrent refresh requests against shared App Group lock...")
    let snapshotToken: String?
    if case .ok(let record) = store.readCredentials() {
      snapshotToken = record.accessToken
    } else {
      snapshotToken = nil
    }
    for index in 1...5 {
      runRefreshTask(label: "burst-\(index)", staleAccessToken: snapshotToken)
    }
  }

  private func runRefreshTask(label: String, staleAccessToken: String?) {
    workQueue.async { [weak self] in
      guard let self else { return }
      let marker = self.store.getSignInMarker()
      guard marker.signedIn else {
        DispatchQueue.main.async {
          self.appendLog("[\(label)] Refused: signed out (open Outpost and sign in).")
          self.refreshStatusDisplay()
        }
        return
      }

      let startedAt = Date()
      let result = self.store.refresh(
        options: RefreshOptions(
          force: true,
          staleAccessToken: staleAccessToken,
          devicePlatform: "ios"
        )
      )
      let elapsedMs = Int(Date().timeIntervalSince(startedAt) * 1000)

      DispatchQueue.main.async {
        self.appendLog("[\(label)] \(self.describeResult(result)) (\(elapsedMs)ms)")
        self.refreshStatusDisplay()
      }
    }
  }

  private func refreshStatusDisplay() {
    workQueue.async { [weak self] in
      guard let self else { return }
      let marker = self.store.getSignInMarker()
      let read = self.store.readCredentials()

      let summary: String
      switch read {
      case .empty:
        summary = "Status: Signed out (open Outpost and sign in)\nMarker signedIn: \(marker.signedIn)"
      case .temporarilyUnavailable(let code, let message):
        summary = "Status: Temporarily unavailable (\(code))\n\(message)"
      case .unreadable(let code, let message):
        summary = "Status: Unreadable (\(code))\n\(message)\nPlease sign in again in Outpost."
      case .ok(let record):
        // Never display raw access/refresh token secrets in UI or logs.
        summary = [
          "Status: Signed in",
          "Instance: \(record.instanceUrl)",
          "Family: \(record.familyId)",
          "Expires: \(record.accessExpiresAt)",
          "Pending attempt: \(record.pendingAttemptId ?? "none")",
          "Marker signedIn: \(marker.signedIn)",
        ].joined(separator: "\n")
      }

      DispatchQueue.main.async {
        self.statusLabel.text = summary
      }
    }
  }

  private func describeResult(_ result: RefreshResult) -> String {
    switch result {
    case .ok(_, let expiresAt, let familyId):
      return "OK family=\(familyId) expires=\(expiresAt)"
    case .noCredentials:
      return "NO_CREDENTIALS"
    case .appTooOld(let minRev, _):
      return "APP_TOO_OLD minRevision=\(minRev.map(String.init) ?? "unknown")"
    case .terminalRejected(let reason, let code, _):
      return "TERMINAL_REJECTED reason=\(reason.rawValue) code=\(code ?? "none")"
    case .transientError(let message, let httpStatus, _):
      return "TRANSIENT_ERROR http=\(httpStatus.map(String.init) ?? "none") \(message)"
    }
  }

  private func appendLog(_ line: String) {
    let ts = OutpostAuthStoreCore.formatISO8601(Date())
    let entry = "[\(ts)] \(line)\n"
    logView.text = entry + (logView.text ?? "")
  }
}

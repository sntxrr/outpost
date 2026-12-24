import ExpoModulesCore
import Foundation
import UIKit

#if canImport(OutpostPushCore)
import OutpostPushCore
#endif

public final class OutpostPushModule: Module {
  private static let foregroundPushAlertEvent = "onForegroundPushAlert"
  private static let notificationTapEvent = "onNotificationTap"
  private static let challengeVerifiedEvent = "onChallengeVerified"
  private static let pushTokenEvent = "onPushToken"
  private static let pushTokenErrorEvent = "onPushTokenError"

  private let core = OutpostPushCore.shared
  private let workerQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.push.module",
    qos: .userInitiated,
    attributes: .concurrent
  )
  private let observerLock = NSLock()
  private var observingForegroundAlerts = false
  private var observingNotificationTaps = false
  private var observingChallengeVerified = false
  private var observingPushToken = false
  private var observingPushTokenError = false

  public func definition() -> ModuleDefinition {
    Name("OutpostPush")

    Events(
      Self.foregroundPushAlertEvent,
      Self.notificationTapEvent,
      Self.challengeVerifiedEvent,
      Self.pushTokenEvent,
      Self.pushTokenErrorEvent
    )

    OnStartObserving(Self.foregroundPushAlertEvent) { [weak self] in
      self?.updateEventSinks(foreground: true)
    }

    OnStopObserving(Self.foregroundPushAlertEvent) { [weak self] in
      self?.updateEventSinks(foreground: false)
    }

    OnStartObserving(Self.notificationTapEvent) { [weak self] in
      self?.updateEventSinks(taps: true)
    }

    OnStopObserving(Self.notificationTapEvent) { [weak self] in
      self?.updateEventSinks(taps: false)
    }

    OnStartObserving(Self.challengeVerifiedEvent) { [weak self] in
      self?.updateEventSinks(challengeVerified: true)
    }

    OnStopObserving(Self.challengeVerifiedEvent) { [weak self] in
      self?.updateEventSinks(challengeVerified: false)
    }

    OnStartObserving(Self.pushTokenEvent) { [weak self] in
      self?.updateEventSinks(pushToken: true)
    }

    OnStopObserving(Self.pushTokenEvent) { [weak self] in
      self?.updateEventSinks(pushToken: false)
    }

    OnStartObserving(Self.pushTokenErrorEvent) { [weak self] in
      self?.updateEventSinks(pushTokenError: true)
    }

    OnStopObserving(Self.pushTokenErrorEvent) { [weak self] in
      self?.updateEventSinks(pushTokenError: false)
    }

    OnDestroy { [weak self] in
      self?.updateEventSinks(
        foreground: false,
        taps: false,
        challengeVerified: false,
        pushToken: false,
        pushTokenError: false
      )
    }

    AsyncFunction("signRegistration") { (input: [String: Any], promise: Promise) in
      self.workerQueue.async {
        guard
          let rawPlatform = (input["platform"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          let platform = PushPlatform(rawValue: rawPlatform),
          let deviceToken = (input["deviceToken"] as? String) ?? (input["device_token"] as? String),
          let appId = (input["appId"] as? String) ?? (input["app_id"] as? String)
        else {
          promise.reject("INVALID_ARGUMENT", "signRegistration requires platform, deviceToken, and appId.")
          return
        }
        do {
          let result = try self.core.signRegistration(
            platform: platform,
            deviceToken: deviceToken,
            appId: appId
          )
          promise.resolve(result.toDictionary())
        } catch {
          promise.reject("SIGN_REGISTRATION_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("signChallenge") { (input: [String: Any], promise: Promise) in
      self.workerQueue.async {
        guard
          let challengeNonce = (input["challengeNonce"] as? String) ?? (input["challenge_nonce"] as? String),
          let deviceToken = (input["deviceToken"] as? String) ?? (input["device_token"] as? String),
          let instanceIdHash = (input["instanceIdHash"] as? String) ?? (input["instance_id_hash"] as? String)
        else {
          promise.reject(
            "INVALID_ARGUMENT",
            "signChallenge requires challengeNonce, deviceToken, and instanceIdHash."
          )
          return
        }
        do {
          let result = try self.core.signChallenge(
            challengeNonce: challengeNonce,
            deviceToken: deviceToken,
            instanceIdHash: instanceIdHash
          )
          promise.resolve(result.toDictionary())
        } catch {
          promise.reject("SIGN_CHALLENGE_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("setPendingChallengeContext") { (rawContext: [String: Any]?, promise: Promise) in
      self.workerQueue.async {
        do {
          if let rawContext {
            guard let context = PendingChallengeContext.fromDictionary(rawContext) else {
              promise.reject(
                "INVALID_ARGUMENT",
                "setPendingChallengeContext requires valid deviceId, instanceIdHash, and deviceToken."
              )
              return
            }
            try self.core.setPendingChallengeContext(context)
            promise.resolve(nil)
            // Replay any silent challenge that beat the registration HTTP response
            // without blocking the JS caller on network I/O.
            let core = self.core
            self.workerQueue.async {
              _ = core.replayBufferedChallengeIfMatched()
            }
            return
          } else {
            try self.core.setPendingChallengeContext(nil)
            promise.resolve(nil)
          }
        } catch {
          promise.reject("PENDING_CHALLENGE_STORE_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("getPushTokenInfo") { (promise: Promise) in
      self.workerQueue.async {
        promise.resolve(self.core.getPushTokenInfo()?.toDictionary())
      }
    }

    AsyncFunction("getPushTokenStatus") { (forceRefresh: Bool?, promise: Promise) in
      self.workerQueue.async {
        if forceRefresh == true {
          self.core.requestPushTokenRegistration(
            triggerRegistration: {
              DispatchQueue.main.async {
                UIApplication.shared.registerForRemoteNotifications()
              }
            },
            completion: { status in
              promise.resolve(status.toDictionary())
            }
          )
        } else {
          promise.resolve(self.core.getPushTokenStatus().toDictionary())
        }
      }
    }

    AsyncFunction("getApnsEnvironment") { (promise: Promise) in
      self.workerQueue.async {
        promise.resolve(self.core.getApnsEnvironment().rawValue)
      }
    }

    AsyncFunction("sweepDelivered") { (promise: Promise) in
      self.workerQueue.async {
        let result = self.core.sweepDelivered()
        promise.resolve(result.toDictionary())
      }
    }

    AsyncFunction("setBadgeCount") { (count: Int, promise: Promise) in
      self.workerQueue.async {
        guard count >= 0 else {
          promise.reject("INVALID_ARGUMENT", "Badge count must be a non-negative integer.")
          return
        }
        promise.resolve(self.core.setBadgeCount(count))
      }
    }

    AsyncFunction("clearAllNotificationsAndBadge") { (promise: Promise) in
      self.workerQueue.async {
        self.core.clearAllNotificationsAndBadge()
        promise.resolve(nil)
      }
    }

    AsyncFunction("wipeDevicePushKey") { (promise: Promise) in
      self.workerQueue.async {
        do {
          try self.core.wipeDevicePushKey()
          promise.resolve(nil)
        } catch {
          promise.reject("WIPE_DEVICE_PUSH_KEY_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("getInitialNotificationTap") { (promise: Promise) in
      self.workerQueue.async {
        promise.resolve(self.core.consumeInitialNotificationTap())
      }
    }

    AsyncFunction("openNotificationSettings") { (promise: Promise) in
      DispatchQueue.main.async {
        guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else {
          promise.resolve(false)
          return
        }
        UIApplication.shared.open(url, options: [:]) { opened in
          promise.resolve(opened)
        }
      }
    }
  }

  private func updateEventSinks(
    foreground: Bool? = nil,
    taps: Bool? = nil,
    challengeVerified: Bool? = nil,
    pushToken: Bool? = nil,
    pushTokenError: Bool? = nil
  ) {
    observerLock.lock()
    defer { observerLock.unlock() }
    if let foreground {
      observingForegroundAlerts = foreground
    }
    if let taps {
      observingNotificationTaps = taps
    }
    if let challengeVerified {
      observingChallengeVerified = challengeVerified
    }
    if let pushToken {
      observingPushToken = pushToken
    }
    if let pushTokenError {
      observingPushTokenError = pushTokenError
    }

    // Use explicit if/else rather than ternary expressions (`flag ? { ... } : nil`),
    // which triggers a Swift type-checker crash on @Sendable optional closures (Xcode 27.2 / Swift 6.4.2).
    let fgSink: PushEventRouter.EventSink?
    if observingForegroundAlerts {
      fgSink = { [weak self] payload in
        let body: [String: Any?] = payload
        self?.sendEvent(Self.foregroundPushAlertEvent, body)
      }
    } else {
      fgSink = nil
    }

    let tapSink: PushEventRouter.EventSink?
    if observingNotificationTaps {
      tapSink = { [weak self] payload in
        let body: [String: Any?] = payload
        self?.sendEvent(Self.notificationTapEvent, body)
      }
    } else {
      tapSink = nil
    }

    let challengeSink: PushEventRouter.EventSink?
    if observingChallengeVerified {
      challengeSink = { [weak self] payload in
        let body: [String: Any?] = payload
        self?.sendEvent(Self.challengeVerifiedEvent, body)
      }
    } else {
      challengeSink = nil
    }

    let tokenSink: PushEventRouter.EventSink?
    if observingPushToken {
      tokenSink = { [weak self] payload in
        let body: [String: Any?] = payload
        self?.sendEvent(Self.pushTokenEvent, body)
      }
    } else {
      tokenSink = nil
    }

    let tokenErrorSink: PushEventRouter.EventSink?
    if observingPushTokenError {
      tokenErrorSink = { [weak self] payload in
        let body: [String: Any?] = payload
        self?.sendEvent(Self.pushTokenErrorEvent, body)
      }
    } else {
      tokenErrorSink = nil
    }

    core.eventRouter.setEventSink(
      onForegroundAlert: fgSink,
      onNotificationTap: tapSink,
      onChallengeVerified: challengeSink,
      onPushToken: tokenSink,
      onPushTokenError: tokenErrorSink
    )
  }
}

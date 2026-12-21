import ExpoModulesCore
import Foundation

public final class OutpostAuthStoreModule: Module {
  private let store = OutpostAuthStoreCore.fromBundle()
  // Concurrent: every core call takes the App Group lock itself, so calls never
  // overlap on the credentials. A serial queue would make a background refresh
  // with a 3-second lock limit wait behind a foreground refresh's network call
  // before its timer even started.
  private let workerQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.auth-store.worker",
    qos: .userInitiated,
    attributes: .concurrent
  )

  public func definition() -> ModuleDefinition {
    Name("OutpostAuthStore")

    AsyncFunction("readCredentials") { (promise: Promise) in
      self.workerQueue.async {
        let result = self.store.readCredentials()
        promise.resolve(result.toDictionary())
      }
    }

    AsyncFunction("saveCredentials") { (rawRecord: [String: Any], promise: Promise) in
      self.workerQueue.async {
        guard let record = AuthCredentialRecord.fromDictionary(rawRecord) else {
          promise.reject(
            "INVALID_CREDENTIAL_RECORD",
            "Credential record is missing required fields"
          )
          return
        }
        do {
          try self.store.saveCredentials(record)
          promise.resolve(nil)
        } catch {
          promise.reject("SAVE_CREDENTIALS_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("clearCredentials") { (promise: Promise) in
      self.workerQueue.async {
        do {
          try self.store.clearCredentials()
          promise.resolve(nil)
        } catch {
          promise.reject("CLEAR_CREDENTIALS_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("refresh") { (rawOptions: [String: Any]?, promise: Promise) in
      self.workerQueue.async {
        let options = RefreshOptions.fromDictionary(rawOptions)
        let result = self.store.refresh(options: options)
        promise.resolve(result.toDictionary())
      }
    }

    AsyncFunction("getSignInMarker") { (promise: Promise) in
      self.workerQueue.async {
        let marker = self.store.getSignInMarker()
        promise.resolve(marker.toDictionary())
      }
    }

    AsyncFunction("hasInstallMarker") { (promise: Promise) in
      self.workerQueue.async {
        promise.resolve(self.store.hasInstallMarker())
      }
    }

    AsyncFunction("writeInstallMarker") { (promise: Promise) in
      self.workerQueue.async {
        do {
          try self.store.writeInstallMarker()
          promise.resolve(nil)
        } catch {
          promise.reject("WRITE_INSTALL_MARKER_FAILED", error.localizedDescription)
        }
      }
    }
  }
}

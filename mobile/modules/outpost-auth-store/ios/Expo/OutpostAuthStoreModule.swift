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

    AsyncFunction("updateSignInMarkerUserId") { (userId: String?, promise: Promise) in
      self.workerQueue.async {
        do {
          try self.store.updateSignInMarkerUserId(userId)
          promise.resolve(nil)
        } catch {
          promise.reject("UPDATE_SIGN_IN_MARKER_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("getSharedCapabilities") { (promise: Promise) in
      self.workerQueue.async {
        promise.resolve(self.store.getSharedCapabilities()?.toDictionary())
      }
    }

    AsyncFunction("setSharedCapabilities") { (raw: [String: Any], promise: Promise) in
      self.workerQueue.async {
        guard let metadata = SharedCapabilitiesMetadata.fromDictionary(raw) else {
          promise.reject("INVALID_SHARED_METADATA", "Shared capabilities payload is missing required fields")
          return
        }
        do {
          try self.store.setSharedCapabilities(metadata)
          promise.resolve(nil)
        } catch {
          promise.reject("WRITE_SHARED_METADATA_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("getSharedAppLock") { (promise: Promise) in
      self.workerQueue.async {
        promise.resolve(self.store.getSharedAppLock().toDictionary())
      }
    }

    AsyncFunction("setSharedAppLock") { (raw: [String: Any], promise: Promise) in
      self.workerQueue.async {
        guard let metadata = SharedAppLockMetadata.fromDictionary(raw) else {
          promise.reject("INVALID_SHARED_METADATA", "Shared app lock payload is missing appLockEnabled")
          return
        }
        do {
          try self.store.setSharedAppLock(metadata)
          promise.resolve(nil)
        } catch {
          promise.reject("WRITE_SHARED_METADATA_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("getSharedDriveFolders") { (promise: Promise) in
      self.workerQueue.async {
        promise.resolve(self.store.getSharedDriveFolderSnapshot()?.toDictionary())
      }
    }

    AsyncFunction("setSharedDriveFolders") { (raw: [String: Any], promise: Promise) in
      self.workerQueue.async {
        guard let snapshot = SharedDriveFolderSnapshot.fromDictionary(raw) else {
          promise.reject("INVALID_SHARED_METADATA", "Shared Drive folders payload is missing required fields")
          return
        }
        do {
          try self.store.setSharedDriveFolderSnapshot(snapshot)
          promise.resolve(nil)
        } catch {
          promise.reject("WRITE_SHARED_METADATA_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("clearSharedMetadata") { (promise: Promise) in
      self.workerQueue.async {
        do {
          try self.store.clearSharedMetadata()
          promise.resolve(nil)
        } catch {
          promise.reject("CLEAR_SHARED_METADATA_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("clearShareHandoff") { (promise: Promise) in
      self.workerQueue.async {
        do {
          try self.store.clearShareHandoff()
          promise.resolve(nil)
        } catch {
          promise.reject("CLEAR_SHARE_HANDOFF_FAILED", error.localizedDescription)
        }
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

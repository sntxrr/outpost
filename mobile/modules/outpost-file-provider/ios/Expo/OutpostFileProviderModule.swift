import ExpoModulesCore
import FileProvider
import Foundation

#if canImport(OutpostFileProviderCore)
import OutpostFileProviderCore
#elseif canImport(OutpostFileProvider)
import OutpostFileProvider
#endif

/// Main-app Expo Modules Core bridge for managing Outpost's iOS `NSFileProviderDomain`
/// registration, working-set / folder enumerator signaling, and clean sign-out teardown.
public final class OutpostFileProviderModule: Module {
  private let stateStore = FileProviderStateStore.fromBundle(.main)
  private let conflictHandoffStore = FileProviderConflictHandoffStore.fromBundle(.main)

  private func clearAllProviderState() throws {
    var firstError: Error?
    do {
      try stateStore.clearAll()
    } catch {
      firstError = error
    }
    do {
      try conflictHandoffStore.clearAll()
    } catch {
      if firstError == nil {
        firstError = error
      }
    }
    if let firstError {
      throw firstError
    }
  }

  public func definition() -> ModuleDefinition {
    Name("OutpostFileProvider")

    AsyncFunction("registerDomain") { (domainId: String, displayName: String, promise: Promise) in
      let trimmedId = domainId.trimmingCharacters(in: .whitespacesAndNewlines)
      let trimmedName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmedId.isEmpty, !trimmedName.isEmpty else {
        promise.reject("INVALID_DOMAIN", "domainId and displayName must be non-empty.")
        return
      }

      let domain = NSFileProviderDomain(
        identifier: NSFileProviderDomainIdentifier(rawValue: trimmedId),
        displayName: trimmedName
      )
      NSFileProviderManager.add(domain) { error in
        if let error {
          promise.reject("REGISTER_DOMAIN_FAILED", error.localizedDescription)
          return
        }
        promise.resolve([
          "id": trimmedId,
          "displayName": trimmedName,
        ])
      }
    }

    AsyncFunction("removeDomain") { (domainId: String, promise: Promise) in
      let trimmedId = domainId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmedId.isEmpty else {
        promise.reject("INVALID_DOMAIN", "domainId must be non-empty.")
        return
      }

      NSFileProviderManager.getDomainsWithCompletionHandler { domains, listError in
        if let listError {
          try? self.stateStore.clearAll()
          promise.reject("LIST_DOMAINS_FAILED", listError.localizedDescription)
          return
        }

        guard let target = domains.first(where: { $0.identifier.rawValue == trimmedId }) else {
          try? self.stateStore.clearAll()
          promise.resolve(false)
          return
        }

        NSFileProviderManager.remove(target, mode: .removeAll) { _, removeError in
          try? self.stateStore.clearAll()
          if let removeError {
            let nsErr = removeError as NSError
            if nsErr.domain == NSCocoaErrorDomain && nsErr.code == NSFileNoSuchFileError {
              promise.resolve(false)
              return
            }
            promise.reject("REMOVE_DOMAIN_FAILED", removeError.localizedDescription)
            return
          }
          promise.resolve(true)
        }
      }
    }

    AsyncFunction("removeAllDomains") { (promise: Promise) in
      NSFileProviderManager.getDomainsWithCompletionHandler { domains, listError in
        if let listError {
          try? self.clearAllProviderState()
          promise.reject("LIST_DOMAINS_FAILED", listError.localizedDescription)
          return
        }

        if domains.isEmpty {
          try? self.clearAllProviderState()
          promise.resolve(0)
          return
        }

        let group = DispatchGroup()
        let lock = NSLock()
        var firstError: Error?
        var removedCount = 0

        for domain in domains {
          group.enter()
          NSFileProviderManager.remove(domain, mode: .removeAll) { _, error in
            lock.lock()
            if let error {
              let nsErr = error as NSError
              if !(nsErr.domain == NSCocoaErrorDomain && nsErr.code == NSFileNoSuchFileError),
                 firstError == nil {
                firstError = error
              }
            } else {
              removedCount += 1
            }
            lock.unlock()
            group.leave()
          }
        }

        group.notify(queue: .global(qos: .userInitiated)) {
          try? self.clearAllProviderState()
          if let firstError {
            promise.reject("REMOVE_ALL_DOMAINS_FAILED", firstError.localizedDescription)
          } else {
            promise.resolve(removedCount)
          }
        }
      }
    }

    AsyncFunction("listDomains") { (promise: Promise) in
      NSFileProviderManager.getDomainsWithCompletionHandler { domains, error in
        if let error {
          promise.reject("LIST_DOMAINS_FAILED", error.localizedDescription)
          return
        }
        let mapped: [[String: Any]] = domains.map { domain in
          [
            "id": domain.identifier.rawValue,
            "displayName": domain.displayName,
          ]
        }
        promise.resolve(mapped)
      }
    }

    AsyncFunction("signalEnumerator") { (domainId: String, containerIdentifier: String?, promise: Promise) in
      let trimmedId = domainId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmedId.isEmpty else {
        promise.reject("INVALID_DOMAIN", "domainId must be non-empty.")
        return
      }

      NSFileProviderManager.getDomainsWithCompletionHandler { domains, listError in
        if let listError {
          promise.reject("LIST_DOMAINS_FAILED", listError.localizedDescription)
          return
        }

        guard let domain = domains.first(where: { $0.identifier.rawValue == trimmedId }),
              let manager = NSFileProviderManager(for: domain) else {
          promise.resolve(false)
          return
        }

        let targetContainer: NSFileProviderItemIdentifier
        let rawContainer = containerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        switch rawContainer {
        case "", "workingSet", FileProviderConstants.workingSetIdentifier:
          targetContainer = .workingSet
        case "root", "rootContainer", FileProviderConstants.rootIdentifier:
          targetContainer = .rootContainer
        default:
          targetContainer = NSFileProviderItemIdentifier(rawValue: rawContainer)
        }

        manager.signalEnumerator(for: targetContainer) { error in
          if let error {
            promise.reject("SIGNAL_ENUMERATOR_FAILED", error.localizedDescription)
            return
          }
          promise.resolve(true)
        }
      }
    }

    AsyncFunction("clearState") { (promise: Promise) in
      do {
        try self.clearAllProviderState()
        promise.resolve(nil)
      } catch {
        promise.reject("CLEAR_STATE_FAILED", error.localizedDescription)
      }
    }
  }
}

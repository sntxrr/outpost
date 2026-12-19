import ExpoModulesCore
import UIKit

private final class HardwareShortcutKeyCommandController: UIViewController {
  var onSearchShortcut: (() -> Void)?

  override var keyCommands: [UIKeyCommand]? {
    let command = UIKeyCommand(
      title: "Search",
      action: #selector(handleSearchShortcut),
      input: "k",
      modifierFlags: .command
    )
    command.wantsPriorityOverSystemBehavior = true
    return [command]
  }

  @objc private func handleSearchShortcut() {
    onSearchShortcut?()
  }
}

public final class OutpostKeyboardShortcutsModule: Module {
  private weak var shortcutController: HardwareShortcutKeyCommandController?

  public func definition() -> ModuleDefinition {
    Name("OutpostKeyboardShortcuts")

    Events("onHardwareKeyShortcut")

    OnStartObserving {
      DispatchQueue.main.async { [weak self] in
        self?.attachShortcutController()
      }
    }

    OnStopObserving {
      DispatchQueue.main.async { [weak self] in
        self?.detachShortcutController()
      }
    }

    OnDestroy {
      DispatchQueue.main.async { [weak self] in
        self?.detachShortcutController()
      }
    }
  }

  private func attachShortcutController() {
    if shortcutController != nil {
      return
    }
    guard
      let root = UIApplication.shared.connectedScenes
        .compactMap({ $0 as? UIWindowScene })
        .flatMap({ $0.windows })
        .first(where: { $0.isKeyWindow })?.rootViewController
    else {
      return
    }

    let controller = HardwareShortcutKeyCommandController()
    controller.view.isHidden = true
    controller.view.isUserInteractionEnabled = false
    controller.view.frame = .zero
    controller.onSearchShortcut = { [weak self] in
      self?.sendEvent("onHardwareKeyShortcut", [
        "key": "k",
        "metaKey": true,
        "ctrlKey": false,
        "altKey": false,
        "shiftKey": false,
        "repeat": false,
      ])
    }

    root.addChild(controller)
    root.view.addSubview(controller.view)
    controller.didMove(toParent: root)
    shortcutController = controller
  }

  private func detachShortcutController() {
    guard let controller = shortcutController else {
      return
    }
    controller.willMove(toParent: nil)
    controller.view.removeFromSuperview()
    controller.removeFromParent()
    shortcutController = nil
  }
}

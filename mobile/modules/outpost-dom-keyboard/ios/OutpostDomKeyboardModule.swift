import ExpoModulesCore
import ObjectiveC.runtime
import UIKit
import WebKit

/// WKWebView only raises the software keyboard for `element.focus()` when the
/// focus comes from a tap inside the page. Outpost's Markdown editors focus
/// from code when a sheet opens (cursor at the end, keyboard up), so this
/// module reports those focus requests as user-initiated — the same approach
/// as react-native-webview's `keyboardDisplayRequiresUserAction={false}`.
///
/// It only changes behavior for Expo DOM editor web views (`DomWKWebView`);
/// every other WKWebView in the app (mail HTML, OAuth) keeps the system rule.
enum DomKeyboardFocusPatch {
  private static var installed = false

  private static let selector = sel_getUid(
    "_elementDidFocus:userIsInteracting:blurPreviousNode:activityStateChanges:userObject:"
  )

  // `activityStateChanges` is WebKit's `OptionSet<ActivityState>` bitmask, not
  // a BOOL. It is forwarded as a full register-width integer so no flag bits
  // are lost on the way through.
  private typealias ElementDidFocus = @convention(c) (
    AnyObject, Selector, UnsafeRawPointer?, Bool, Bool, UInt, AnyObject?
  ) -> Void

  /// Returns true when the patch is active (installed now or earlier).
  @discardableResult
  static func install() -> Bool {
    if installed { return true }
    guard
      let contentViewClass = NSClassFromString("WKContentView"),
      let method = class_getInstanceMethod(contentViewClass, selector)
    else {
      return false
    }
    let original = unsafeBitCast(method_getImplementation(method), to: ElementDidFocus.self)
    let sel = selector
    let block: @convention(block) (AnyObject, UnsafeRawPointer?, Bool, Bool, UInt, AnyObject?) -> Void = {
      contentView, element, userIsInteracting, blurPreviousNode, activityStateChanges, userObject in
      let allow = userIsInteracting || isInsideDomEditor(contentView)
      original(contentView, sel, element, allow, blurPreviousNode, activityStateChanges, userObject)
    }
    method_setImplementation(method, imp_implementationWithBlock(block))
    installed = true
    return true
  }

  private static func isInsideDomEditor(_ object: AnyObject) -> Bool {
    var view = (object as? UIView)?.superview
    while let current = view {
      if current is WKWebView {
        return NSStringFromClass(type(of: current)).hasSuffix("DomWKWebView")
      }
      view = current.superview
    }
    return false
  }
}

public final class OutpostDomKeyboardModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OutpostDomKeyboard")

    // Runs on the main queue without blocking the JS thread.
    AsyncFunction("enableProgrammaticFocusKeyboard") { () -> Bool in
      DomKeyboardFocusPatch.install()
    }.runOnQueue(.main)
  }
}

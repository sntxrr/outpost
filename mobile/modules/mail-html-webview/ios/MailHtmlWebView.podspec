Pod::Spec.new do |s|
  s.name             = 'MailHtmlWebView'
  s.version          = '0.1.0'
  s.summary          = 'Script-free sandboxed HTML mail WebView with auto-sizing, scale-to-fit, and native network firewall'
  s.description      = 'Outpost MailHtmlWebView (ADR-0034): WKWebView with allowsContentJavaScript=false, nonPersistent data store, WKContentRuleList firewall, WKContentWorld.defaultClient measurement, in-pane pinch-to-zoom, and strict link interception.'
  s.homepage         = 'https://github.com/tumbleweedlabs/outpost'
  s.license          = 'MIT'
  s.author           = 'Tumbleweed Labs'
  s.source           = { :git => 'https://github.com/tumbleweedlabs/outpost.git', :tag => s.version.to_s }
  s.platforms        = { :ios => '16.4' }
  s.swift_version    = '5.9'
  s.static_framework = true
  s.default_subspec  = 'Expo'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.subspec 'Core' do |core|
    core.source_files = 'Core/**/*.swift'
    core.frameworks   = 'Foundation', 'UIKit', 'WebKit', 'CryptoKit'
  end

  s.subspec 'Expo' do |expo|
    expo.source_files = 'Expo/**/*.swift'
    expo.dependency   'MailHtmlWebView/Core'
    expo.dependency   'ExpoModulesCore'
  end
end

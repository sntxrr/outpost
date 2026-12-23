Pod::Spec.new do |s|
  s.name             = 'OutpostPush'
  s.version          = '0.1.0'
  s.summary          = 'Outpost native iOS push module and Notification Service Extension core'
  s.description      = 'Provides pure-Swift zero-content notification hydration for OutpostNotificationService, ECDSA P-256 Keychain device signing with monotonic counters, Instance-bound challenge verification, delivered notification sweeping, and Expo Modules Core app-target bindings.'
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

  # Plain Foundation + Security + CryptoKit + UserNotifications core usable by
  # the pure-Swift OutpostNotificationService extension without loading React
  # Native, Hermes, or ExpoModulesCore (ADR-0026 / ADR-0035).
  s.subspec 'Core' do |core|
    core.source_files = 'Core/**/*.swift'
    core.frameworks   = 'Foundation', 'Security', 'CryptoKit', 'UserNotifications'
    core.dependency   'OutpostAuthStore/Core'
  end

  # Expo Modules Core bridge and AppDelegate subscriber used by the main app target.
  s.subspec 'Expo' do |expo|
    expo.source_files = 'Expo/**/*.{swift,h,m}'
    expo.frameworks   = 'Foundation', 'Security', 'UIKit', 'UserNotifications'
    expo.dependency   'OutpostPush/Core'
    expo.dependency   'OutpostAuthStore/Core'
    expo.dependency   'ExpoModulesCore'
  end
end

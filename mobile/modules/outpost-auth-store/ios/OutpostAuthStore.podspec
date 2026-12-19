Pod::Spec.new do |s|
  s.name             = 'OutpostAuthStore'
  s.version          = '0.1.0'
  s.summary          = 'Outpost native auth credential store with serialized token refresh'
  s.description      = 'Stores Outpost OAuth credentials in the iOS standard Keychain access group (this-device-only) with App Group file locking, serialized refresh, pending_attempt_id persistence, and shared sign-in markers.'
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

  # Plain Foundation + Security core usable by standalone native targets
  # (OutpostAuthRefreshHelper, Share Extension, Notification Service Extension,
  # File Provider) without loading React Native or ExpoModulesCore (ADR-0035).
  s.subspec 'Core' do |core|
    core.source_files = 'Core/**/*.swift'
    core.frameworks   = 'Foundation', 'Security'
  end

  # Expo Modules Core bridge used by the main React Native app target.
  s.subspec 'Expo' do |expo|
    expo.source_files = 'Expo/**/*.swift'
    expo.dependency   'OutpostAuthStore/Core'
    expo.dependency   'ExpoModulesCore'
  end
end

Pod::Spec.new do |s|
  s.name             = 'OutpostTus'
  s.version          = '0.1.0'
  s.summary          = 'Outpost background tus uploads and Available Offline downloads'
  s.description      = 'Wraps TUSKit on background URLSessions for resumable Drive uploads of any size (including pure-Swift iOS Share Extension and File Provider uploads staged in backup-excluded App Group storage) and runs explicit Available Offline downloads as background download tasks, with fresh Bearer tokens from outpost-auth-store.'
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

  # Plain Foundation core usable by standalone native targets and macOS `swift test`
  # without loading ExpoModulesCore, React Native, or TUSKit (ADR-0035).
  s.subspec 'Core' do |core|
    core.source_files = 'Core/**/*.swift'
    core.frameworks   = 'Foundation'
  end

  # Extension-safe transfer engine linking TUSKit and OutpostAuthStore/Core
  # without depending on ExpoModulesCore, React Native, or UIKit (ADR-0035).
  s.subspec 'Transfers' do |transfers|
    transfers.source_files = 'Transfers/**/*.swift'
    transfers.frameworks   = 'Foundation'
    transfers.dependency   'OutpostTus/Core'
    transfers.dependency   'OutpostAuthStore/Core'
  end

  # Expo Modules Core bridge and AppDelegate subscriber used only by the main app target.
  s.subspec 'Expo' do |expo|
    expo.source_files = 'Expo/**/*.swift'
    expo.frameworks   = 'Foundation', 'UIKit'
    expo.dependency   'OutpostTus/Core'
    expo.dependency   'OutpostTus/Transfers'
    expo.dependency   'ExpoModulesCore'
  end

  # TUSKit 3.7+ adds the per-request header generator Outpost needs for fresh
  # Bearer tokens and ships only as a Swift package (CocoaPods support ended
  # at 3.6.0), so it is linked through React Native's SPM bridge. Registered on
  # the root pod spec because RN's SPMManager matches targets by root pod name.
  spm_dependency(s,
    url: 'https://github.com/tus/TUSKit.git',
    requirement: { kind: 'exactVersion', version: '3.7.1' },
    products: ['TUSKit']
  )
end

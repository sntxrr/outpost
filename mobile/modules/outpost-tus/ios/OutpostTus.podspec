Pod::Spec.new do |s|
  s.name             = 'OutpostTus'
  s.version          = '0.1.0'
  s.summary          = 'Outpost background tus uploads and Available Offline downloads'
  s.description      = 'Wraps TUSKit on background URLSessions for resumable Drive uploads over 5 MiB and runs explicit Available Offline downloads as background download tasks, with fresh Bearer tokens from outpost-auth-store and durable app-private staging.'
  s.homepage         = 'https://github.com/tumbleweedlabs/outpost'
  s.license          = 'MIT'
  s.author           = 'Tumbleweed Labs'
  s.source           = { :git => 'https://github.com/tumbleweedlabs/outpost.git', :tag => s.version.to_s }
  s.platforms        = { :ios => '16.4' }
  s.swift_version    = '5.9'
  s.static_framework = true

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = 'Core/**/*.swift', 'Transfers/**/*.swift', 'Expo/**/*.swift'
  s.dependency 'ExpoModulesCore'
  s.dependency 'OutpostAuthStore/Core'

  # TUSKit 3.7+ adds the per-request header generator Outpost needs for fresh
  # Bearer tokens and ships only as a Swift package (CocoaPods support ended
  # at 3.6.0), so it is linked through React Native's SPM bridge.
  spm_dependency(s,
    url: 'https://github.com/tus/TUSKit.git',
    requirement: { kind: 'exactVersion', version: '3.7.1' },
    products: ['TUSKit']
  )
end

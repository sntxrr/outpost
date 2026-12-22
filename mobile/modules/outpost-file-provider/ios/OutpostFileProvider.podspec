Pod::Spec.new do |s|
  s.name             = 'OutpostFileProvider'
  s.version          = '0.1.0'
  s.summary          = 'Outpost pure-Swift iOS File Provider extension core and app bridge'
  s.description      = 'Provides the pure-Swift OutpostFileProvider (NSFileProviderReplicatedExtension) Drive engine with streaming downloads/uploads, X-Outpost-Write-ETag + If-Match edit-in-place, offline file-save replay with byte-checked 412 conflict copies, S3 202 job polling, /api/v1/sync/changes delta enumeration, best-effort thumbnails, and Expo Modules Core domain management bindings (ADR-0035 / ADR-0036 / ADR-0037).'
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

  # Plain Foundation + UniformTypeIdentifiers + CryptoKit core usable by the
  # pure-Swift OutpostFileProvider extension and macOS `swift test` without
  # loading React Native, Hermes, ExpoModulesCore, or SQLite (ADR-0035 / ADR-0036).
  s.subspec 'Core' do |core|
    core.source_files = 'Core/**/*.swift'
    core.frameworks   = 'Foundation', 'UniformTypeIdentifiers', 'CryptoKit'
    core.dependency   'OutpostAuthStore/Core'
    core.dependency   'OutpostTus/Core'
  end

  # Expo Modules Core bridge used only by the main React Native app target to
  # register/remove NSFileProviderDomain, signal enumerators, and clear state.
  s.subspec 'Expo' do |expo|
    expo.source_files = 'Expo/**/*.swift'
    expo.frameworks   = 'Foundation', 'FileProvider'
    expo.dependency   'OutpostFileProvider/Core'
    expo.dependency   'OutpostAuthStore/Core'
    expo.dependency   'ExpoModulesCore'
  end
end

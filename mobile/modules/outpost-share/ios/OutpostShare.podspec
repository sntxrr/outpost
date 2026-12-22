Pod::Spec.new do |s|
  s.name             = 'OutpostShare'
  s.version          = '0.1.0'
  s.summary          = 'Outpost pure-Swift iOS Share Extension core'
  s.description      = 'Provides pure-Swift Share Sheet destination routing, App Lock Drive folder privacy, atomic Share hand-off capture writing, and inline Scratchpad/Note/Task submission for OutpostShareExtension without loading React Native, Hermes, ExpoModulesCore, or app SQLite databases (ADR-0035 / ADR-0036).'
  s.homepage         = 'https://github.com/tumbleweedlabs/outpost'
  s.license          = 'MIT'
  s.author           = 'Tumbleweed Labs'
  s.source           = { :git => 'https://github.com/tumbleweedlabs/outpost.git', :tag => s.version.to_s }
  s.platforms        = { :ios => '16.4' }
  s.swift_version    = '5.9'
  s.static_framework = true
  s.default_subspec  = 'Core'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  # Plain Foundation + LocalAuthentication + UniformTypeIdentifiers core usable by
  # the pure-Swift OutpostShareExtension without loading React Native, Hermes,
  # ExpoModulesCore, or SQLite (ADR-0035 / ADR-0036).
  s.subspec 'Core' do |core|
    core.source_files = 'Core/**/*.swift'
    core.frameworks   = 'Foundation', 'LocalAuthentication', 'UniformTypeIdentifiers'
    core.dependency   'OutpostAuthStore/Core'
    core.dependency   'OutpostTus/Core'
  end
end

Pod::Spec.new do |s|
  s.name           = 'OutpostKeyboardShortcuts'
  s.version        = '0.1.0'
  s.summary        = 'Hardware keyboard shortcut bridge for Outpost Mobile (Cmd+K / Ctrl+K)'
  s.description    = 'Forwards iPadOS UIKeyCommand and Android hardware key events to Outpost Unified Search.'
  s.homepage       = 'https://github.com/tumbleweedlabs/outpost'
  s.license        = 'Apache-2.0'
  s.author         = 'Tumbleweed Labs'
  s.source         = { :path => '.' }
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'

  s.dependency 'ExpoModulesCore'
  s.source_files   = 'OutpostKeyboardShortcutsModule.swift'
end

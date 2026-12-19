Pod::Spec.new do |s|
  s.name           = 'OutpostAppIcon'
  s.version        = '0.1.0'
  s.summary        = 'Dynamic theme-aware app icon switcher for Outpost Mobile'
  s.description    = 'Switches the iOS Home Screen icon to match the selected Outpost palette and Light/Dark/System mode.'
  s.homepage       = 'https://github.com/tumbleweedlabs/outpost'
  s.license        = 'Apache-2.0'
  s.author         = 'Tumbleweed Labs'
  s.source         = { :path => '.' }
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'

  s.dependency 'ExpoModulesCore'
  s.source_files   = 'OutpostAppIconModule.swift'
end

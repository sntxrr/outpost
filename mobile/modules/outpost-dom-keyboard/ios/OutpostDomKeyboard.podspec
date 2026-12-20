Pod::Spec.new do |s|
  s.name           = 'OutpostDomKeyboard'
  s.version        = '0.1.0'
  s.summary        = 'Lets Outpost editor web views raise the keyboard when focused from code'
  s.description    = 'iOS counterpart of react-native-webview keyboardDisplayRequiresUserAction={false}, scoped to Expo DOM (DomWKWebView) editors.'
  s.homepage       = 'https://github.com/tumbleweedlabs/outpost'
  s.license        = 'Apache-2.0'
  s.author         = 'Tumbleweed Labs'
  s.source         = { :path => '.' }
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'

  s.dependency 'ExpoModulesCore'
  s.source_files   = 'OutpostDomKeyboardModule.swift'
end

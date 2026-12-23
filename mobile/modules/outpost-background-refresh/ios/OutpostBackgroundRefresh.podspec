Pod::Spec.new do |s|
  s.name             = 'OutpostBackgroundRefresh'
  s.version          = '0.1.0'
  s.summary          = 'Outpost native iOS BGAppRefreshTask and BGProcessingTask background refresh scheduler'
  s.description      = 'Registers both daytime battery BGAppRefreshTask and overnight/charging BGProcessingTask with BGTaskScheduler and routes wakeups through Expo TaskManager to Outpost headless JS without opening SQLite natively (ADR-0036).'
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
    core.frameworks   = 'Foundation'
  end

  s.subspec 'Expo' do |expo|
    expo.source_files = 'Expo/**/*.{swift,h,m}'
    expo.frameworks   = 'Foundation', 'UIKit', 'BackgroundTasks'
    expo.dependency   'OutpostBackgroundRefresh/Core'
    expo.dependency   'ExpoModulesCore'
  end
end

Pod::Spec.new do |s|
  s.name           = 'BackupExclusion'
  s.version        = '0.2.0'
  s.summary        = 'Carozerra iOS backup exclusion helper'
  s.description    = 'Marks app-owned saved audio directories as excluded from iCloud backup.'
  s.license        = 'MIT'
  s.author         = 'Carozerra'
  s.homepage       = 'https://github.com/dj-horsedeck-mpeg/carozerra-player'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.9'
  s.source         = { :git => 'https://github.com/dj-horsedeck-mpeg/carozerra-player.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end

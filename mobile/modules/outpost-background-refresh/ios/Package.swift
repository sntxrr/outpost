// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "OutpostBackgroundRefreshCore",
  platforms: [
    .iOS(.v16),
    .macOS(.v13),
  ],
  products: [
    .library(
      name: "OutpostBackgroundRefreshCore",
      targets: ["OutpostBackgroundRefreshCore"]
    ),
  ],
  targets: [
    .target(
      name: "OutpostBackgroundRefreshCore",
      path: "Core"
    ),
    .testTarget(
      name: "OutpostBackgroundRefreshCoreTests",
      dependencies: ["OutpostBackgroundRefreshCore"],
      path: "Tests/OutpostBackgroundRefreshCoreTests"
    ),
  ]
)

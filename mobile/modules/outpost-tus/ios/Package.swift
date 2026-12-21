// swift-tools-version: 5.9
import PackageDescription

// Host-side unit tests for the dependency-free transfer core
// (`swift test --package-path mobile/modules/outpost-tus/ios`).
let package = Package(
  name: "OutpostTusCore",
  platforms: [
    .iOS(.v16),
    .macOS(.v13),
  ],
  products: [
    .library(name: "OutpostTusCore", targets: ["OutpostTusCore"]),
  ],
  targets: [
    .target(name: "OutpostTusCore", path: "Core"),
    .testTarget(
      name: "OutpostTusCoreTests",
      dependencies: ["OutpostTusCore"],
      path: "Tests/OutpostTusCoreTests"
    ),
  ]
)

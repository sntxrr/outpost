// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "OutpostAuthStoreCore",
  platforms: [
    .iOS(.v16),
    .macOS(.v13),
  ],
  products: [
    .library(
      name: "OutpostAuthStoreCore",
      targets: ["OutpostAuthStoreCore"]
    ),
  ],
  targets: [
    .target(
      name: "OutpostAuthStoreCore",
      path: "Core"
    ),
    .testTarget(
      name: "OutpostAuthStoreCoreTests",
      dependencies: ["OutpostAuthStoreCore"],
      path: "Tests/OutpostAuthStoreCoreTests"
    ),
  ]
)

// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "OutpostPushCore",
  platforms: [
    .iOS(.v16),
    .macOS(.v13),
  ],
  products: [
    .library(
      name: "OutpostPushCore",
      targets: ["OutpostPushCore"]
    ),
  ],
  dependencies: [
    .package(path: "Packages/OutpostAuthStoreCore"),
  ],
  targets: [
    .target(
      name: "OutpostPushCore",
      dependencies: [
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
      ],
      path: "Core"
    ),
    .testTarget(
      name: "OutpostPushCoreTests",
      dependencies: [
        "OutpostPushCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
      ],
      path: "Tests/OutpostPushCoreTests"
    ),
  ]
)

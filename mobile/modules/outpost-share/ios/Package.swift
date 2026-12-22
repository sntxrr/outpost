// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "OutpostShareCore",
  platforms: [
    .iOS(.v16),
    .macOS(.v13),
  ],
  products: [
    .library(
      name: "OutpostShareCore",
      targets: ["OutpostShareCore"]
    ),
  ],
  dependencies: [
    .package(path: "Packages/OutpostAuthStoreCore"),
    .package(path: "Packages/OutpostTusCore"),
  ],
  targets: [
    .target(
      name: "OutpostShareCore",
      dependencies: [
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
      ],
      path: "Core"
    ),
    .testTarget(
      name: "OutpostShareCoreTests",
      dependencies: [
        "OutpostShareCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
      ],
      path: "Tests/OutpostShareCoreTests"
    ),
  ]
)

// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "OutpostFileProviderCore",
  platforms: [
    .iOS(.v16),
    .macOS(.v13),
  ],
  products: [
    .library(
      name: "OutpostFileProviderCore",
      targets: ["OutpostFileProviderCore"]
    ),
  ],
  dependencies: [
    .package(path: "Packages/OutpostAuthStoreCore"),
    .package(path: "Packages/OutpostTusCore"),
  ],
  targets: [
    .target(
      name: "OutpostFileProviderCore",
      dependencies: [
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
      ],
      path: "Core"
    ),
    .testTarget(
      name: "OutpostFileProviderCoreTests",
      dependencies: [
        "OutpostFileProviderCore",
        .product(name: "OutpostAuthStoreCore", package: "OutpostAuthStoreCore"),
        .product(name: "OutpostTusCore", package: "OutpostTusCore"),
      ],
      path: "Tests/OutpostFileProviderCoreTests"
    ),
  ]
)

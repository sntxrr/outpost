// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "MailHtmlWebViewCore",
  platforms: [
    .iOS(.v16),
  ],
  products: [
    .library(
      name: "MailHtmlWebViewCore",
      targets: ["MailHtmlWebViewCore"]
    ),
  ],
  targets: [
    .target(
      name: "MailHtmlWebViewCore",
      path: "Core"
    ),
    .testTarget(
      name: "MailHtmlWebViewCoreTests",
      dependencies: ["MailHtmlWebViewCore"],
      path: "Tests/MailHtmlWebViewCoreTests"
    ),
  ]
)

// swift-tools-version:5.7
import PackageDescription

let package = Package(
  name: "tauri-plugin-ritmo-auth",
  platforms: [
    .iOS(.v16)
  ],
  products: [
    .library(
      name: "tauri-plugin-ritmo-auth",
      type: .static,
      targets: ["tauri-plugin-ritmo-auth"]
    )
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-ritmo-auth",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources"
    )
  ]
)

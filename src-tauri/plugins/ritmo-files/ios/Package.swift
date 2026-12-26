// swift-tools-version:5.7
import PackageDescription

let package = Package(
  name: "tauri-plugin-ritmo-files",
  platforms: [
    .iOS(.v16)
  ],
  products: [
    .library(
      name: "tauri-plugin-ritmo-files",
      type: .static,
      targets: ["tauri-plugin-ritmo-files"]
    )
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-ritmo-files",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources"
    )
  ]
)

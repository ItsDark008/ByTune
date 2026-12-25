// swift-tools-version:5.7
import PackageDescription

let package = Package(
  name: "tauri-plugin-bytune-files",
  platforms: [
    .iOS(.v16)
  ],
  products: [
    .library(
      name: "tauri-plugin-bytune-files",
      type: .static,
      targets: ["tauri-plugin-bytune-files"]
    )
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-bytune-files",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources"
    )
  ]
)

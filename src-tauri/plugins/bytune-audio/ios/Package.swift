// swift-tools-version:5.7
import PackageDescription

let package = Package(
  name: "tauri-plugin-bytune-audio",
  platforms: [
    .iOS(.v16)
  ],
  products: [
    .library(
      name: "tauri-plugin-bytune-audio",
      type: .static,
      targets: ["tauri-plugin-bytune-audio"]
    )
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-bytune-audio",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources"
    )
  ]
)

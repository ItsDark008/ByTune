// swift-tools-version:5.7
import PackageDescription

let package = Package(
  name: "tauri-plugin-ritmo-audio",
  platforms: [
    .iOS(.v16)
  ],
  products: [
    .library(
      name: "tauri-plugin-ritmo-audio",
      type: .static,
      targets: ["tauri-plugin-ritmo-audio"]
    )
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-ritmo-audio",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources"
    )
  ]
)

// swift-tools-version:5.7
import PackageDescription

let package = Package(
  name: "tauri-plugin-bytune-auth",
  platforms: [
    .iOS(.v16)
  ],
  products: [
    .library(
      name: "tauri-plugin-bytune-auth",
      type: .static,
      targets: ["tauri-plugin-bytune-auth"]
    )
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-bytune-auth",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources"
    )
  ]
)

use std::fs;
use std::path::PathBuf;

fn main() {
    if let Ok(target) = std::env::var("TARGET") {
        println!("cargo:rustc-env=BYTUNE_TARGET_TRIPLE={target}");

        // In debug/dev builds, `sidecar.rs` runs `node dist-sidecar/sidecar.cjs`
        // directly so developers don't have to rebuild the 90MB SEA binary on every edit.
        // Tauri's `externalBin` check still expects the target-triple path to exist at
        // compile time, so create a 0-byte placeholder only for debug builds.
        // Release builds never create a placeholder and require the real SEA binary.
        if std::env::var("PROFILE").as_deref() == Ok("debug") {
            let ext = if target.contains("windows") { ".exe" } else { "" };
            let bin = PathBuf::from("binaries").join(format!("bytune-sidecar-{target}{ext}"));
            if !bin.exists() {
                if let Some(parent) = bin.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = fs::write(&bin, []);
            }
        }
    }
    tauri_build::build()
}

const COMMANDS: &[&str] = &[
    "oauth_authorize",
    "oauth_cancel",
    "mint_po_token",
    "invalidate_po_token",
    "spotify_connect",
    "apple_connect",
    "clear_auth_cookies",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();
}

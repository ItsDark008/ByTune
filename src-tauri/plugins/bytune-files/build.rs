const COMMANDS: &[&str] = &[
    "pick_folder",
    "pick_audio_files",
    "resolve_bookmarks",
    "keychain_get",
    "keychain_set",
    "keychain_delete",
    "share_text",
    "share_image",
    "save_image_to_photos",
    "copy_image",
    "trigger_haptic",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .build();
}

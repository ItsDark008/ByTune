const COMMANDS: &[&str] = &[
    "load_deck",
    "play_deck",
    "pause_deck",
    "seek_deck",
    "set_deck_volume",
    "set_deck_rate",
    "clear_deck",
    "set_eq",
    "set_headroom",
    "set_now_playing",
    "pre_arm_next",
    "set_queue_window",
    "open_route_picker",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();
}

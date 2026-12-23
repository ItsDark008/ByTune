// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    bytune_lib::linux_log::apply_startup_env_guards();
    bytune_lib::run()
}

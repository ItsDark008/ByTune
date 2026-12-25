use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Manager, Runtime, State,
};

pub mod models;
#[cfg(desktop)]
mod desktop;
#[cfg(mobile)]
mod mobile;

#[cfg(desktop)]
pub use desktop::ByTuneFiles;
#[cfg(mobile)]
pub use mobile::ByTuneFiles;

use models::*;

#[tauri::command]
async fn pick_folder<R: Runtime>(_app: AppHandle<R>, files: State<'_, ByTuneFiles<R>>) -> Result<PickFolderResult, String> {
    files.pick_folder().await
}

#[tauri::command]
async fn pick_audio_files<R: Runtime>(_app: AppHandle<R>, files: State<'_, ByTuneFiles<R>>) -> Result<PickAudioFilesResult, String> {
    files.pick_audio_files().await
}

#[tauri::command]
async fn resolve_bookmarks<R: Runtime>(_app: AppHandle<R>, files: State<'_, ByTuneFiles<R>>) -> Result<Vec<String>, String> {
    files.resolve_bookmarks().await
}

#[tauri::command]
async fn keychain_get<R: Runtime>(_app: AppHandle<R>, files: State<'_, ByTuneFiles<R>>, key: String) -> Result<Option<String>, String> {
    files.keychain_get(KeychainKeyArgs { key }).await
}

#[tauri::command]
async fn keychain_set<R: Runtime>(
    _app: AppHandle<R>,
    files: State<'_, ByTuneFiles<R>>,
    key: String,
    value: String,
) -> Result<(), String> {
    files.keychain_set(KeychainSetArgs { key, value }).await
}

#[tauri::command]
async fn keychain_delete<R: Runtime>(_app: AppHandle<R>, files: State<'_, ByTuneFiles<R>>, key: String) -> Result<(), String> {
    files.keychain_delete(KeychainKeyArgs { key }).await
}

#[tauri::command]
async fn share_text<R: Runtime>(
    _app: AppHandle<R>,
    files: State<'_, ByTuneFiles<R>>,
    text: String,
    title: Option<String>,
) -> Result<(), String> {
    files.share_text(ShareTextArgs { text, title }).await
}

#[tauri::command]
async fn share_image<R: Runtime>(
    _app: AppHandle<R>,
    files: State<'_, ByTuneFiles<R>>,
    png_base64: String,
    name: Option<String>,
) -> Result<(), String> {
    files.share_image(ImageArgs { png_base64, name }).await
}

#[tauri::command]
async fn save_image_to_photos<R: Runtime>(
    _app: AppHandle<R>,
    files: State<'_, ByTuneFiles<R>>,
    png_base64: String,
    name: Option<String>,
) -> Result<SaveImageResult, String> {
    files.save_image_to_photos(ImageArgs { png_base64, name }).await
}

#[tauri::command]
async fn copy_image<R: Runtime>(
    _app: AppHandle<R>,
    files: State<'_, ByTuneFiles<R>>,
    png_base64: String,
    name: Option<String>,
) -> Result<bool, String> {
    files.copy_image(ImageArgs { png_base64, name }).await
}

#[tauri::command]
async fn trigger_haptic<R: Runtime>(_app: AppHandle<R>, files: State<'_, ByTuneFiles<R>>, style: String) -> Result<(), String> {
    files.trigger_haptic(HapticArgs { style }).await
}

/// The back gesture on the first page: the app leaves the screen and the music keeps playing (Android).
#[tauri::command]
async fn move_to_background<R: Runtime>(_app: AppHandle<R>, files: State<'_, ByTuneFiles<R>>) -> Result<(), String> {
    files.move_to_background().await
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("bytune-files")
        .invoke_handler(tauri::generate_handler![
            pick_folder,
            pick_audio_files,
            resolve_bookmarks,
            keychain_get,
            keychain_set,
            keychain_delete,
            share_text,
            share_image,
            save_image_to_photos,
            copy_image,
            trigger_haptic,
            move_to_background,
        ])
        .setup(|app, api| {
            #[cfg(mobile)]
            let files = mobile::init(app, api)?;
            #[cfg(desktop)]
            let files = desktop::init(app, api)?;
            app.manage(files);
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::models::*;

    #[test]
    fn files_models_serialize_camel_case() {
        let img = ImageArgs {
            png_base64: "iVBORw0KGgo=".into(),
            name: Some("replay.png".into()),
        };
        let v = serde_json::to_value(&img).unwrap();
        assert_eq!(v["pngBase64"], "iVBORw0KGgo=");
        assert_eq!(v["name"], "replay.png");
    }
}

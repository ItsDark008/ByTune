use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Manager, Runtime, State,
};

pub mod models;
#[cfg(not(target_os = "ios"))]
mod desktop;
#[cfg(target_os = "ios")]
mod mobile;

#[cfg(not(target_os = "ios"))]
pub use desktop::ByTuneAudio;
#[cfg(target_os = "ios")]
pub use mobile::ByTuneAudio;

use models::*;

#[tauri::command]
async fn load_deck<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, deck: u8, url: String) -> Result<(), String> {
    audio.load_deck(LoadDeckArgs { deck, url }).await
}

#[tauri::command]
async fn play_deck<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, deck: u8) -> Result<(), String> {
    audio.play_deck(DeckArgs { deck }).await
}

#[tauri::command]
async fn pause_deck<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, deck: u8) -> Result<(), String> {
    audio.pause_deck(DeckArgs { deck }).await
}

#[tauri::command]
async fn seek_deck<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, deck: u8, position: f64) -> Result<(), String> {
    audio.seek_deck(SeekDeckArgs { deck, position }).await
}

#[tauri::command]
async fn set_deck_volume<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, deck: u8, volume: f64) -> Result<(), String> {
    audio.set_deck_volume(SetDeckVolumeArgs { deck, volume }).await
}

#[tauri::command]
async fn set_deck_rate<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, deck: u8, rate: f64) -> Result<(), String> {
    audio.set_deck_rate(SetDeckRateArgs { deck, rate }).await
}

#[tauri::command]
async fn clear_deck<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, deck: u8) -> Result<(), String> {
    audio.clear_deck(DeckArgs { deck }).await
}

#[tauri::command]
async fn set_eq<R: Runtime>(
    _app: AppHandle<R>,
    audio: State<'_, ByTuneAudio<R>>,
    enabled: bool,
    gains: Vec<f64>,
    headroom_db: f64,
    auto_headroom: bool,
) -> Result<(), String> {
    audio
        .set_eq(SetEqArgs {
            enabled,
            gains,
            headroom_db,
            auto_headroom,
        })
        .await
}

#[tauri::command]
async fn set_headroom<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, headroom_db: f64) -> Result<(), String> {
    audio.set_headroom(SetHeadroomArgs { headroom_db }).await
}

#[tauri::command]
async fn set_now_playing<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, meta: Option<NowPlayingMeta>) -> Result<(), String> {
    audio.set_now_playing(SetNowPlayingArgs { meta }).await
}

#[tauri::command]
async fn pre_arm_next<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>, next: Option<PreArmPayload>) -> Result<(), String> {
    audio.pre_arm_next(PreArmArgs { next }).await
}

#[tauri::command]
async fn set_queue_window<R: Runtime>(
    _app: AppHandle<R>,
    audio: State<'_, ByTuneAudio<R>>,
    items: Vec<QueueWindowItem>,
    current_index: usize,
) -> Result<(), String> {
    audio
        .set_queue_window(SetQueueWindowArgs { items, current_index })
        .await
}

#[tauri::command]
async fn open_route_picker<R: Runtime>(_app: AppHandle<R>, audio: State<'_, ByTuneAudio<R>>) -> Result<(), String> {
    audio.open_route_picker().await
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("bytune-audio")
        .invoke_handler(tauri::generate_handler![
            load_deck,
            play_deck,
            pause_deck,
            seek_deck,
            set_deck_volume,
            set_deck_rate,
            clear_deck,
            set_eq,
            set_headroom,
            set_now_playing,
            pre_arm_next,
            set_queue_window,
            open_route_picker,
        ])
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            let audio = mobile::init(app, api)?;
            #[cfg(not(target_os = "ios"))]
            let audio = desktop::init(app, api)?;
            app.manage(audio);
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::models::*;

    #[test]
    fn audio_models_serialize_camel_case() {
        let args = SetEqArgs {
            enabled: true,
            gains: vec![3.0, 0.0, -2.5],
            headroom_db: 2.1,
            auto_headroom: true,
        };
        let v = serde_json::to_value(&args).unwrap();
        assert_eq!(v["headroomDb"], 2.1);
        assert_eq!(v["autoHeadroom"], true);

        let pre = PreArmPayload {
            deck: 1,
            url: "http://127.0.0.1:4567/?id=abc".into(),
            track_id: "abc".into(),
            title: "Song".into(),
            artist: "Artist".into(),
            album: "Album".into(),
            thumb: "".into(),
            duration: 180.0,
            lufs: Some(-11.5),
            seek_sec: Some(0.5),
        };
        let pv = serde_json::to_value(&pre).unwrap();
        assert_eq!(pv["trackId"], "abc");
        assert_eq!(pv["seekSec"], 0.5);
    }
}

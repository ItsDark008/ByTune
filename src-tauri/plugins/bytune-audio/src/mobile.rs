use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::Value;
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    plugin::{PluginApi, PluginHandle},
    AppHandle, Emitter, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_bytune_audio);

#[derive(Debug, Deserialize)]
struct NativeEventEnvelope {
    event: String,
    payload: Value,
}

#[derive(serde::Serialize)]
struct RegisterListenerPayload {
    event: String,
    handler: Channel,
}

pub fn init<R: Runtime, C: DeserializeOwned>(
    app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<ByTuneAudio<R>, String> {
    #[cfg(target_os = "ios")]
    let registered = api.register_ios_plugin(init_plugin_bytune_audio);
    #[cfg(target_os = "android")]
    let registered = api.register_android_plugin("com.bytune.audio", "ByTuneAudioPlugin");
    let handle = registered.map_err(|e| format!("failed to register bytune-audio plugin: {e}"))?;

    // Wire native Swift events (timeupdate, state, error, remote-command,
    // route-unplug, interruption, background-advanced) through Tauri's official
    // Channel -> AppHandle::emit bridge so JS `listen("bytune-audio://...")` works natively.
    let app_handle = app.clone();
    let channel = Channel::new(move |body: InvokeResponseBody| {
        if let InvokeResponseBody::Json(raw) = body {
            if let Ok(env) = serde_json::from_str::<NativeEventEnvelope>(&raw) {
                let _ = app_handle.emit(&env.event, env.payload);
            }
        }
        Ok(())
    });
    let _ = handle.run_mobile_plugin::<()>(
        "registerListener",
        RegisterListenerPayload {
            event: "bytune-event".to_string(),
            handler: channel,
        },
    );

    Ok(ByTuneAudio(handle))
}

pub struct ByTuneAudio<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> ByTuneAudio<R> {
    async fn call<T: serde::Serialize>(&self, cmd: &str, args: T) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async::<()>(cmd, args)
            .await
            .map_err(|e| format!("bytune-audio.{cmd} failed: {e}"))
    }

    pub async fn load_deck(&self, args: LoadDeckArgs) -> Result<(), String> {
        self.call("loadDeck", args).await
    }
    pub async fn play_deck(&self, args: DeckArgs) -> Result<(), String> {
        self.call("playDeck", args).await
    }
    pub async fn pause_deck(&self, args: DeckArgs) -> Result<(), String> {
        self.call("pauseDeck", args).await
    }
    pub async fn seek_deck(&self, args: SeekDeckArgs) -> Result<(), String> {
        self.call("seekDeck", args).await
    }
    pub async fn set_deck_volume(&self, args: SetDeckVolumeArgs) -> Result<(), String> {
        self.call("setDeckVolume", args).await
    }
    pub async fn set_deck_rate(&self, args: SetDeckRateArgs) -> Result<(), String> {
        self.call("setDeckRate", args).await
    }
    pub async fn clear_deck(&self, args: DeckArgs) -> Result<(), String> {
        self.call("clearDeck", args).await
    }
    pub async fn set_eq(&self, args: SetEqArgs) -> Result<(), String> {
        self.call("setEq", args).await
    }
    pub async fn set_headroom(&self, args: SetHeadroomArgs) -> Result<(), String> {
        self.call("setHeadroom", args).await
    }
    pub async fn set_now_playing(&self, args: SetNowPlayingArgs) -> Result<(), String> {
        self.call("setNowPlaying", args).await
    }
    pub async fn pre_arm_next(&self, args: PreArmArgs) -> Result<(), String> {
        self.call("preArmNext", args).await
    }
    pub async fn set_queue_window(&self, args: SetQueueWindowArgs) -> Result<(), String> {
        self.call("setQueueWindow", args).await
    }
    pub async fn open_route_picker(&self) -> Result<(), String> {
        self.call("openRoutePicker", serde_json::json!({})).await
    }
}

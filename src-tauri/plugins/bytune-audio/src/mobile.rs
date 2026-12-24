use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::Value;
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    plugin::{PluginApi, PluginHandle},
    AppHandle, Emitter, Runtime,
};

use crate::models::*;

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
    let handle = api
        .register_ios_plugin(init_plugin_bytune_audio)
        .map_err(|e| format!("failed to register bytune-audio iOS plugin: {e}"))?;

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
    fn call<T: serde::Serialize>(&self, cmd: &str, args: T) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<()>(cmd, args)
            .map_err(|e| format!("bytune-audio.{cmd} failed: {e}"))
    }

    pub fn load_deck(&self, args: LoadDeckArgs) -> Result<(), String> {
        self.call("loadDeck", args)
    }
    pub fn play_deck(&self, args: DeckArgs) -> Result<(), String> {
        self.call("playDeck", args)
    }
    pub fn pause_deck(&self, args: DeckArgs) -> Result<(), String> {
        self.call("pauseDeck", args)
    }
    pub fn seek_deck(&self, args: SeekDeckArgs) -> Result<(), String> {
        self.call("seekDeck", args)
    }
    pub fn set_deck_volume(&self, args: SetDeckVolumeArgs) -> Result<(), String> {
        self.call("setDeckVolume", args)
    }
    pub fn set_deck_rate(&self, args: SetDeckRateArgs) -> Result<(), String> {
        self.call("setDeckRate", args)
    }
    pub fn clear_deck(&self, args: DeckArgs) -> Result<(), String> {
        self.call("clearDeck", args)
    }
    pub fn set_eq(&self, args: SetEqArgs) -> Result<(), String> {
        self.call("setEq", args)
    }
    pub fn set_headroom(&self, args: SetHeadroomArgs) -> Result<(), String> {
        self.call("setHeadroom", args)
    }
    pub fn set_now_playing(&self, args: SetNowPlayingArgs) -> Result<(), String> {
        self.call("setNowPlaying", args)
    }
    pub fn pre_arm_next(&self, args: PreArmArgs) -> Result<(), String> {
        self.call("preArmNext", args)
    }
    pub fn set_queue_window(&self, args: SetQueueWindowArgs) -> Result<(), String> {
        self.call("setQueueWindow", args)
    }
    pub fn open_route_picker(&self) -> Result<(), String> {
        self.call("openRoutePicker", serde_json::json!({}))
    }
}

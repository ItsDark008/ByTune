use std::marker::PhantomData;
use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> Result<ByTuneAudio<R>, String> {
    Ok(ByTuneAudio(PhantomData))
}

pub struct ByTuneAudio<R: Runtime>(PhantomData<fn() -> R>);

impl<R: Runtime> ByTuneAudio<R> {
    pub async fn load_deck(&self, _args: LoadDeckArgs) -> Result<(), String> {
        Err("bytune-audio native plugin is only available on iOS/iPadOS".into())
    }
    pub async fn play_deck(&self, _args: DeckArgs) -> Result<(), String> {
        Err("bytune-audio native plugin is only available on iOS/iPadOS".into())
    }
    pub async fn pause_deck(&self, _args: DeckArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn seek_deck(&self, _args: SeekDeckArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn set_deck_volume(&self, _args: SetDeckVolumeArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn set_deck_rate(&self, _args: SetDeckRateArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn clear_deck(&self, _args: DeckArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn set_eq(&self, _args: SetEqArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn set_headroom(&self, _args: SetHeadroomArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn set_now_playing(&self, _args: SetNowPlayingArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn pre_arm_next(&self, _args: PreArmArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn set_queue_window(&self, _args: SetQueueWindowArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn open_route_picker(&self) -> Result<(), String> {
        Ok(())
    }
}

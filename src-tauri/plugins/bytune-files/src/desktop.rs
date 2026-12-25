use std::marker::PhantomData;
use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> Result<ByTuneFiles<R>, String> {
    Ok(ByTuneFiles(PhantomData))
}

pub struct ByTuneFiles<R: Runtime>(PhantomData<fn() -> R>);

impl<R: Runtime> ByTuneFiles<R> {
    pub async fn pick_folder(&self) -> Result<PickFolderResult, String> {
        Ok(PickFolderResult {
            path: None,
            cancelled: Some(true),
        })
    }
    pub async fn pick_audio_files(&self) -> Result<PickAudioFilesResult, String> {
        Ok(PickAudioFilesResult {
            paths: vec![],
            cancelled: Some(true),
        })
    }
    pub async fn resolve_bookmarks(&self) -> Result<Vec<String>, String> {
        Ok(vec![])
    }
    pub async fn keychain_get(&self, _args: KeychainKeyArgs) -> Result<Option<String>, String> {
        Ok(None)
    }
    pub async fn keychain_set(&self, _args: KeychainSetArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn keychain_delete(&self, _args: KeychainKeyArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn share_text(&self, _args: ShareTextArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn share_image(&self, _args: ImageArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn save_image_to_photos(&self, _args: ImageArgs) -> Result<SaveImageResult, String> {
        Ok(SaveImageResult {
            path: None,
            cancelled: Some(true),
        })
    }
    pub async fn copy_image(&self, _args: ImageArgs) -> Result<bool, String> {
        Ok(false)
    }
    pub async fn trigger_haptic(&self, _args: HapticArgs) -> Result<(), String> {
        Ok(())
    }
    pub async fn move_to_background(&self) -> Result<(), String> {
        Ok(())
    }
}

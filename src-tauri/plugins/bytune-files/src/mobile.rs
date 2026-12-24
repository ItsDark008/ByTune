use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::models::*;

tauri::ios_plugin_binding!(init_plugin_bytune_files);

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<ByTuneFiles<R>, String> {
    let handle = api
        .register_ios_plugin(init_plugin_bytune_files)
        .map_err(|e| format!("failed to register bytune-files iOS plugin: {e}"))?;
    Ok(ByTuneFiles(handle))
}

pub struct ByTuneFiles<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> ByTuneFiles<R> {
    pub async fn pick_folder(&self) -> Result<PickFolderResult, String> {
        self.0
            .run_mobile_plugin_async("pickFolder", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-files.pickFolder failed: {e}"))
    }
    pub async fn pick_audio_files(&self) -> Result<PickAudioFilesResult, String> {
        self.0
            .run_mobile_plugin_async("pickAudioFiles", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-files.pickAudioFiles failed: {e}"))
    }
    pub async fn resolve_bookmarks(&self) -> Result<Vec<String>, String> {
        #[derive(serde::Deserialize)]
        struct Res {
            paths: Vec<String>,
        }
        let r: Res = self
            .0
            .run_mobile_plugin_async("resolveBookmarks", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-files.resolveBookmarks failed: {e}"))?;
        Ok(r.paths)
    }
    pub async fn keychain_get(&self, args: KeychainKeyArgs) -> Result<Option<String>, String> {
        let r: KeychainValueResult = self
            .0
            .run_mobile_plugin_async("keychainGet", args)
            .await
            .map_err(|e| format!("bytune-files.keychainGet failed: {e}"))?;
        Ok(r.value)
    }
    pub async fn keychain_set(&self, args: KeychainSetArgs) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("keychainSet", args)
            .await
            .map_err(|e| format!("bytune-files.keychainSet failed: {e}"))
    }
    pub async fn keychain_delete(&self, args: KeychainKeyArgs) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("keychainDelete", args)
            .await
            .map_err(|e| format!("bytune-files.keychainDelete failed: {e}"))
    }
    pub async fn share_text(&self, args: ShareTextArgs) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("shareText", args)
            .await
            .map_err(|e| format!("bytune-files.shareText failed: {e}"))
    }
    pub async fn share_image(&self, args: ImageArgs) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("shareImage", args)
            .await
            .map_err(|e| format!("bytune-files.shareImage failed: {e}"))
    }
    pub async fn save_image_to_photos(&self, args: ImageArgs) -> Result<SaveImageResult, String> {
        self.0
            .run_mobile_plugin_async("saveImageToPhotos", args)
            .await
            .map_err(|e| format!("bytune-files.saveImageToPhotos failed: {e}"))
    }
    pub async fn copy_image(&self, args: ImageArgs) -> Result<bool, String> {
        #[derive(serde::Deserialize)]
        struct Res {
            ok: bool,
        }
        let r: Res = self
            .0
            .run_mobile_plugin_async("copyImage", args)
            .await
            .map_err(|e| format!("bytune-files.copyImage failed: {e}"))?;
        Ok(r.ok)
    }
    pub async fn trigger_haptic(&self, args: HapticArgs) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("triggerHaptic", args)
            .await
            .map_err(|e| format!("bytune-files.triggerHaptic failed: {e}"))
    }
}

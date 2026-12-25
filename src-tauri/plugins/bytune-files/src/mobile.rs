use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_bytune_files);

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<ByTuneFiles<R>, String> {
    #[cfg(target_os = "ios")]
    let registered = api.register_ios_plugin(init_plugin_bytune_files);
    #[cfg(target_os = "android")]
    let registered = api.register_android_plugin("com.bytune.files", "ByTuneFilesPlugin");
    let handle = registered.map_err(|e| format!("failed to register bytune-files plugin: {e}"))?;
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
    pub async fn move_to_background(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("moveToBackground", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-files.moveToBackground failed: {e}"))
    }
    /// Copies files another app shared by `content://` into `dir`, and returns the copies' paths.
    #[cfg(target_os = "android")]
    pub async fn import_opened(&self, uris: Vec<String>, dir: String) -> Result<Vec<String>, String> {
        #[derive(serde::Deserialize)]
        struct Res {
            paths: Vec<String>,
        }
        let r: Res = self
            .0
            .run_mobile_plugin_async("importOpened", serde_json::json!({ "uris": uris, "dir": dir }))
            .await
            .map_err(|e| format!("bytune-files.importOpened failed: {e}"))?;
        Ok(r.paths)
    }
    /// The name the user knows a `content://` file by.
    #[cfg(target_os = "android")]
    pub async fn display_name(&self, uri: String) -> Result<Option<String>, String> {
        #[derive(serde::Deserialize)]
        struct Res {
            name: Option<String>,
        }
        let r: Res = self
            .0
            .run_mobile_plugin_async("displayName", serde_json::json!({ "uri": uri }))
            .await
            .map_err(|e| format!("bytune-files.displayName failed: {e}"))?;
        Ok(r.name)
    }
}

use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_bytune_auth);

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<ByTuneAuth<R>, String> {
    #[cfg(target_os = "ios")]
    let registered = api.register_ios_plugin(init_plugin_bytune_auth);
    #[cfg(target_os = "android")]
    let registered = api.register_android_plugin("com.bytune.auth", "ByTuneAuthPlugin");
    let handle = registered.map_err(|e| format!("failed to register bytune-auth plugin: {e}"))?;
    Ok(ByTuneAuth(handle))
}

pub struct ByTuneAuth<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> ByTuneAuth<R> {
    pub async fn oauth_authorize(&self, args: OAuthAuthorizeArgs) -> Result<OAuthAuthorizeResult, String> {
        self.0
            .run_mobile_plugin_async("oauthAuthorize", args)
            .await
            .map_err(|e| format!("bytune-auth.oauthAuthorize failed: {e}"))
    }
    pub async fn oauth_cancel(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("oauthCancel", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-auth.oauthCancel failed: {e}"))
    }
    pub async fn mint_po_token(&self, args: MintPoTokenArgs) -> Result<Option<String>, String> {
        let res: PoTokenResult = self
            .0
            .run_mobile_plugin_async("mintPoToken", args)
            .await
            .map_err(|e| format!("bytune-auth.mintPoToken failed: {e}"))?;
        Ok(res.token)
    }
    pub async fn invalidate_po_token(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("invalidatePoToken", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-auth.invalidatePoToken failed: {e}"))
    }
    pub async fn spotify_connect(&self) -> Result<SpotifyConnectResult, String> {
        self.0
            .run_mobile_plugin_async("spotifyConnect", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-auth.spotifyConnect failed: {e}"))
    }
    pub async fn apple_connect(&self) -> Result<AppleConnectResult, String> {
        self.0
            .run_mobile_plugin_async("appleConnect", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-auth.appleConnect failed: {e}"))
    }
    pub async fn clear_auth_cookies(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async("clearAuthCookies", serde_json::json!({}))
            .await
            .map_err(|e| format!("bytune-auth.clearAuthCookies failed: {e}"))
    }
}

use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::models::*;

tauri::ios_plugin_binding!(init_plugin_bytune_auth);

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<ByTuneAuth<R>, String> {
    let handle = api
        .register_ios_plugin(init_plugin_bytune_auth)
        .map_err(|e| format!("failed to register bytune-auth iOS plugin: {e}"))?;
    Ok(ByTuneAuth(handle))
}

pub struct ByTuneAuth<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> ByTuneAuth<R> {
    pub fn oauth_authorize(&self, args: OAuthAuthorizeArgs) -> Result<OAuthAuthorizeResult, String> {
        self.0
            .run_mobile_plugin("oauthAuthorize", args)
            .map_err(|e| format!("bytune-auth.oauthAuthorize failed: {e}"))
    }
    pub fn oauth_cancel(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin("oauthCancel", serde_json::json!({}))
            .map_err(|e| format!("bytune-auth.oauthCancel failed: {e}"))
    }
    pub fn mint_po_token(&self, args: MintPoTokenArgs) -> Result<Option<String>, String> {
        let res: PoTokenResult = self
            .0
            .run_mobile_plugin("mintPoToken", args)
            .map_err(|e| format!("bytune-auth.mintPoToken failed: {e}"))?;
        Ok(res.token)
    }
    pub fn invalidate_po_token(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin("invalidatePoToken", serde_json::json!({}))
            .map_err(|e| format!("bytune-auth.invalidatePoToken failed: {e}"))
    }
    pub fn spotify_connect(&self) -> Result<SpotifyConnectResult, String> {
        self.0
            .run_mobile_plugin("spotifyConnect", serde_json::json!({}))
            .map_err(|e| format!("bytune-auth.spotifyConnect failed: {e}"))
    }
    pub fn apple_connect(&self) -> Result<AppleConnectResult, String> {
        self.0
            .run_mobile_plugin("appleConnect", serde_json::json!({}))
            .map_err(|e| format!("bytune-auth.appleConnect failed: {e}"))
    }
    pub fn clear_auth_cookies(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin("clearAuthCookies", serde_json::json!({}))
            .map_err(|e| format!("bytune-auth.clearAuthCookies failed: {e}"))
    }
}

use std::marker::PhantomData;
use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> Result<RitmoAuth<R>, String> {
    Ok(RitmoAuth(PhantomData))
}

pub struct RitmoAuth<R: Runtime>(PhantomData<fn() -> R>);

impl<R: Runtime> RitmoAuth<R> {
    pub async fn oauth_authorize(&self, _args: OAuthAuthorizeArgs) -> Result<OAuthAuthorizeResult, String> {
        Err("ritmo-auth native plugin is only available on iOS/iPadOS".into())
    }
    pub async fn oauth_cancel(&self) -> Result<(), String> {
        Ok(())
    }
    pub async fn mint_po_token(&self, _args: MintPoTokenArgs) -> Result<Option<String>, String> {
        Ok(None)
    }
    pub async fn invalidate_po_token(&self) -> Result<(), String> {
        Ok(())
    }
    pub async fn spotify_connect(&self) -> Result<SpotifyConnectResult, String> {
        Err("ritmo-auth native plugin is only available on iOS/iPadOS".into())
    }
    pub async fn apple_connect(&self) -> Result<AppleConnectResult, String> {
        Err("ritmo-auth native plugin is only available on iOS/iPadOS".into())
    }
    pub async fn clear_auth_cookies(&self) -> Result<(), String> {
        Ok(())
    }
}

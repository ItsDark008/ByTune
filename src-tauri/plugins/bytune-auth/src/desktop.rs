use std::marker::PhantomData;
use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> Result<ByTuneAuth<R>, String> {
    Ok(ByTuneAuth(PhantomData))
}

pub struct ByTuneAuth<R: Runtime>(PhantomData<fn() -> R>);

impl<R: Runtime> ByTuneAuth<R> {
    pub fn oauth_authorize(&self, _args: OAuthAuthorizeArgs) -> Result<OAuthAuthorizeResult, String> {
        Err("bytune-auth native plugin is only available on iOS/iPadOS".into())
    }
    pub fn oauth_cancel(&self) -> Result<(), String> {
        Ok(())
    }
    pub fn mint_po_token(&self, _args: MintPoTokenArgs) -> Result<Option<String>, String> {
        Ok(None)
    }
    pub fn invalidate_po_token(&self) -> Result<(), String> {
        Ok(())
    }
    pub fn spotify_connect(&self) -> Result<SpotifyConnectResult, String> {
        Err("bytune-auth native plugin is only available on iOS/iPadOS".into())
    }
    pub fn apple_connect(&self) -> Result<AppleConnectResult, String> {
        Err("bytune-auth native plugin is only available on iOS/iPadOS".into())
    }
    pub fn clear_auth_cookies(&self) -> Result<(), String> {
        Ok(())
    }
}

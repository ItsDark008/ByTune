use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Manager, Runtime, State,
};

pub mod models;
#[cfg(not(target_os = "ios"))]
mod desktop;
#[cfg(target_os = "ios")]
mod mobile;

#[cfg(not(target_os = "ios"))]
pub use desktop::ByTuneAuth;
#[cfg(target_os = "ios")]
pub use mobile::ByTuneAuth;

use models::*;

#[tauri::command]
async fn oauth_authorize<R: Runtime>(
    _app: AppHandle<R>,
    auth: State<'_, ByTuneAuth<R>>,
    url: String,
    callback_scheme: String,
    state: String,
) -> Result<OAuthAuthorizeResult, String> {
    auth.oauth_authorize(OAuthAuthorizeArgs {
        url,
        callback_scheme,
        state,
    })
    .await
}

#[tauri::command]
async fn oauth_cancel<R: Runtime>(_app: AppHandle<R>, auth: State<'_, ByTuneAuth<R>>) -> Result<(), String> {
    auth.oauth_cancel().await
}

#[tauri::command]
async fn mint_po_token<R: Runtime>(
    _app: AppHandle<R>,
    auth: State<'_, ByTuneAuth<R>>,
    visitor_data: String,
) -> Result<Option<String>, String> {
    auth.mint_po_token(MintPoTokenArgs { visitor_data }).await
}

#[tauri::command]
async fn invalidate_po_token<R: Runtime>(_app: AppHandle<R>, auth: State<'_, ByTuneAuth<R>>) -> Result<(), String> {
    auth.invalidate_po_token().await
}

#[tauri::command]
async fn spotify_connect<R: Runtime>(
    _app: AppHandle<R>,
    auth: State<'_, ByTuneAuth<R>>,
) -> Result<SpotifyConnectResult, String> {
    auth.spotify_connect().await
}

#[tauri::command]
async fn apple_connect<R: Runtime>(
    _app: AppHandle<R>,
    auth: State<'_, ByTuneAuth<R>>,
) -> Result<AppleConnectResult, String> {
    auth.apple_connect().await
}

#[tauri::command]
async fn clear_auth_cookies<R: Runtime>(_app: AppHandle<R>, auth: State<'_, ByTuneAuth<R>>) -> Result<(), String> {
    auth.clear_auth_cookies().await
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("bytune-auth")
        .invoke_handler(tauri::generate_handler![
            oauth_authorize,
            oauth_cancel,
            mint_po_token,
            invalidate_po_token,
            spotify_connect,
            apple_connect,
            clear_auth_cookies,
        ])
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            let auth = mobile::init(app, api)?;
            #[cfg(not(target_os = "ios"))]
            let auth = desktop::init(app, api)?;
            app.manage(auth);
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::models::*;

    #[test]
    fn auth_models_serialize_camel_case() {
        let args = OAuthAuthorizeArgs {
            url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            callback_scheme: "com.googleusercontent.apps.demo".into(),
            state: "xyz".into(),
        };
        let v = serde_json::to_value(&args).unwrap();
        assert_eq!(v["callbackScheme"], "com.googleusercontent.apps.demo");
    }
}

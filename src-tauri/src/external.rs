//! Opens URLs, files and folders in the user's default applications.
//!
//! Windows goes through the opener plugin. On Linux the launcher (`xdg-open`, `gio`, ...) is
//! started with the environment an AppImage adds taken out again: its `AppRun` points
//! `LD_LIBRARY_PATH`, `GIO_MODULE_DIR`, `GTK_PATH` and others into the mounted image, and a
//! browser or file manager that inherits them loads the bundled Ubuntu libraries instead of its
//! own and crashes or never opens (which also breaks "Sign in with Google").

use tauri::AppHandle;

/// What to do with one environment variable of a child process.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, PartialEq, Eq)]
enum EnvEdit {
    Set(String, String),
    Remove(String),
}

/// Variables the AppImage launcher sets to values that don't mention the image's path.
#[cfg(any(target_os = "linux", test))]
const APPIMAGE_ONLY_VARS: &[&str] = &["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GTK_THEME", "PYTHONDONTWRITEBYTECODE"];

/// The edits that turn the AppImage's environment back into the desktop session's: every
/// `:`-separated entry inside `appdir` goes, and a variable with nothing left is removed.
#[cfg(any(target_os = "linux", test))]
fn host_env_edits(vars: impl Iterator<Item = (String, String)>, appdir: &str) -> Vec<EnvEdit> {
    let root = appdir.trim_end_matches('/');
    if root.is_empty() {
        return Vec::new();
    }
    let inside = |p: &str| p == root || p.strip_prefix(root).is_some_and(|rest| rest.starts_with('/'));
    let mut edits = Vec::new();
    for (key, value) in vars {
        if APPIMAGE_ONLY_VARS.contains(&key.as_str()) {
            edits.push(EnvEdit::Remove(key));
            continue;
        }
        if !value.split(':').any(inside) {
            continue;
        }
        let kept: Vec<&str> = value.split(':').filter(|p| !p.is_empty() && !inside(p)).collect();
        edits.push(if kept.is_empty() {
            EnvEdit::Remove(key)
        } else {
            EnvEdit::Set(key, kept.join(":"))
        });
    }
    edits
}

#[cfg(target_os = "linux")]
fn use_host_env(cmd: &mut std::process::Command) {
    let Ok(appdir) = std::env::var("APPDIR") else {
        return;
    };
    let vars = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
    for edit in host_env_edits(vars, &appdir) {
        match edit {
            EnvEdit::Set(k, v) => cmd.env(k, v),
            EnvEdit::Remove(k) => cmd.env_remove(k),
        };
    }
}

/// Starts the first launcher that takes `target`. Runs on its own thread, because `xdg-open`
/// may stay up as long as the application it opened.
#[cfg(target_os = "linux")]
fn launch(target: String) {
    use std::process::Stdio;
    std::thread::spawn(move || {
        for mut cmd in open::commands(&target) {
            use_host_env(&mut cmd);
            // Not the AppImage's mount, which would keep it busy after ByTune quits.
            cmd.current_dir("/")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            if cmd.status().is_ok_and(|s| s.success()) {
                return;
            }
        }
        crate::linux_log::log_line("open", "no launcher (xdg-open, gio) could open the target");
    });
}

/// Makes the `bytune://` desktop entry an AppImage wrote for itself the default one. The deep-link
/// plugin runs these too, but with the AppImage's libraries, which the host's tools can't start with.
#[cfg(target_os = "linux")]
pub fn use_own_link_handler(app: &AppHandle) {
    use std::process::{Command, Stdio};
    use tauri::Manager;
    let exe = std::env::current_exe().ok();
    let (Some(exe), Ok(data)) = (exe.as_deref().and_then(|p| p.file_name()), app.path().data_dir()) else {
        return;
    };
    let entry = format!("{}-handler.desktop", exe.to_string_lossy());
    let mut update = Command::new("update-desktop-database");
    update.arg(data.join("applications"));
    let mut default = Command::new("xdg-mime");
    default.args(["default", &entry, "x-scheme-handler/bytune"]);
    for mut cmd in [update, default] {
        use_host_env(&mut cmd);
        let done = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        if !done.is_ok_and(|s| s.success()) {
            crate::linux_log::log_line("deeplink", &format!("{:?} failed", cmd.get_program()));
        }
    }
}

/// Opens a web address in the default browser.
pub fn open_url(app: &AppHandle, url: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        launch(url.to_string());
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
    }
}

/// Opens a file or folder in its default application.
pub fn open_path(app: &AppHandle, path: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        let full = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
        launch(full.to_string_lossy().into_owned());
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener().open_path(path, None::<&str>).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::{host_env_edits, EnvEdit};

    fn edits(vars: &[(&str, &str)], appdir: &str) -> Vec<EnvEdit> {
        host_env_edits(vars.iter().map(|(k, v)| (k.to_string(), v.to_string())), appdir)
    }

    #[test]
    fn takes_the_appimage_out_of_a_child_environment() {
        let out = edits(
            &[
                ("LD_LIBRARY_PATH", "/tmp/.mount_ByTuneX/usr/lib/:/tmp/.mount_ByTuneX/lib/:"),
                ("PATH", "/tmp/.mount_ByTuneX/usr/bin/:/usr/local/bin:/usr/bin"),
                ("GIO_MODULE_DIR", "/tmp/.mount_ByTuneX//usr/lib/gio/modules"),
                ("GTK_THEME", "Adwaita:light"),
                ("HOME", "/home/u"),
                ("OTHER", "/tmp/.mount_ByTuneXY/keep"),
            ],
            "/tmp/.mount_ByTuneX",
        );
        assert_eq!(
            out,
            vec![
                EnvEdit::Remove("LD_LIBRARY_PATH".into()),
                EnvEdit::Set("PATH".into(), "/usr/local/bin:/usr/bin".into()),
                EnvEdit::Remove("GIO_MODULE_DIR".into()),
                EnvEdit::Remove("GTK_THEME".into()),
            ]
        );
    }

    #[test]
    fn an_empty_appdir_changes_nothing() {
        assert!(edits(&[("PATH", "/usr/bin")], "").is_empty());
        assert!(edits(&[("PATH", "/usr/bin")], "/").is_empty());
    }
}

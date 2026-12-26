# Privacy Policy — ByTune Desktop

*Last updated: December 2026*

ByTune Desktop (`TaxPhobiaDevs/ByTune`) is an open-source, client-side desktop music player. Your privacy is respected by design: the application runs locally on your device and does not operate tracking, advertising, or analytics servers.

## 1. Local Data
Your library, playlists, listening history, settings, and preferences are stored locally on your computer. Sensitive session tokens are encrypted using your operating system's native credential storage (Windows DPAPI / macOS Keychain / Linux Secret Service). On Android they are encrypted with a key kept in the app's private storage, which other apps can't read and which is left out of Android's backups.

On Android, ByTune asks for access to your audio files only when you choose a folder. A file you open with ByTune from another app is copied into the app's private storage; removing it from **Opened files** deletes the copy.

## 2. Google OAuth & Google Drive Sync (Optional)
If you choose to sign in with Google to enable cloud sync, ByTune requests only the minimum OAuth scopes required:

- `openid`, `email`, `profile` — used solely to identify your account and display your name/email inside the app.
- `https://www.googleapis.com/auth/drive.appdata` — used exclusively to store and synchronize your ByTune library, playlists, settings, and listening history inside a hidden, app-specific folder in **your own personal Google Drive**. ByTune cannot view, read, modify, or delete any other files in your Google Drive.

Authentication uses the OAuth 2.0 installed-app flow with PKCE directly between your device and Google.

## 3. Third-Party Services & Data Sharing
- **No selling or sharing:** ByTune does **not** sell, rent, trade, or share your personal data or Google user data with third parties, advertisers, or data brokers.
- **No external telemetry:** ByTune does not collect behavioral analytics or telemetry.
- **Music & optional integrations:** Network requests to YouTube Music (and, only if you explicitly choose to connect them, Spotify, Apple Music, or Supabase for Rooms/sync) are made directly from your device to provide playback, metadata, and optional sync features.

## 4. Data Retention & Deletion
- You can sign out or use **Reset App Data** in Settings at any time to wipe all local data and tokens from your computer.
- You can revoke ByTune's access to your Google account and remove its hidden Drive app data at any time from your [Google Account Permissions](https://myaccount.google.com/permissions) and Google Drive settings (*Manage Apps*).

## 5. Contact
For privacy questions or issues, please open an issue on the project repository:
https://github.com/TaxPhobiaDevs/ByTune/issues

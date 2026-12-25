<div align="center">

<img src="src-tauri/icons/icon.png" alt="ByTune icon" width="88" height="88" />

# ByTune

**Free, open-source music player for Windows, Linux and Android — powered by Tauri v2 & Rust.**  
YouTube Music and your local library in one lightweight app, with word-synced lyrics, Rooms, Discord Rich Presence, and zero ads.

<p>
  <a href="https://github.com/ItsDark008/ByTune/releases/latest">
    <img src="https://img.shields.io/github/v/release/ItsDark008/ByTune?style=for-the-badge&label=release&color=e11d48&labelColor=18181b" alt="Latest release" />
  </a>
  <a href="https://github.com/ItsDark008/ByTune/actions/workflows/release.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/ItsDark008/ByTune/release.yml?branch=main&style=for-the-badge&label=build&labelColor=18181b" alt="Build status" />
  </a>
  <a href="https://github.com/ItsDark008/ByTune/releases">
    <img src="https://img.shields.io/github/downloads/ItsDark008/ByTune/total?style=for-the-badge&label=downloads&color=e11d48&labelColor=18181b" alt="Downloads" />
  </a>
  <a href="#installation">
    <img src="https://img.shields.io/badge/Windows_10%2F11_x64-0078D6?style=for-the-badge&logo=windows11&logoColor=white" alt="Windows 10/11 x64" />
    <img src="https://img.shields.io/badge/Linux_x64-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Linux x64" />
    <img src="https://img.shields.io/badge/Android_8%2B-3DDC84?style=for-the-badge&logo=android&logoColor=black" alt="Android 8 or later" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/ItsDark008/ByTune?style=for-the-badge&color=27272a&labelColor=18181b" alt="GPL-3.0 License" />
  </a>
</p>

<p>
  <a href="https://github.com/ItsDark008/ByTune/releases/latest"><strong>Download Latest</strong></a> ·
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#development">Development</a> ·
  <a href="PRIVACY.md">Privacy</a>
</p>

<br />

<img src="docs/screenshots/home.jpg" alt="ByTune desktop music player — home feed, library sidebar, now-playing panel, and player bar" width="100%" />

</div>

> [!NOTE]
> **Unofficial Tauri v2 fork** of [rishiteja21/ByTune](https://github.com/rishiteja21/ByTune), migrated from Electron to **Tauri v2 + Rust + WebView2 + a Node 24 SEA sidecar** for lower RAM usage and smaller installers while preserving the full UI, features, and GPL-3.0 license.  
> Official builds target **Windows 10/11 (x64)**, **Linux (x64)** and, from the first release with an APK, **Android 8+**.

---

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Native Tauri v2 + Rust Core</h3>
      Replaces Electron with the system's web view (WebView2 on Windows, WebKitGTK on Linux), a local Rust <code>127.0.0.1</code> HTTP Range stream proxy, native file dialogs, <code>bytune://</code> deep links, and a Node 24 Single Executable Application (SEA) sidecar.
    </td>
    <td width="50%" valign="top">
      <h3>YouTube Music &amp; Local Library</h3>
      Personalized Home feed, Explore (moods, genres, podcasts), full catalog search, offline downloads, and local folder scanning (MP3, M4A/AAC, FLAC, WAV, OGG, Opus) with embedded artwork &amp; tags.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Word-Synced Lyrics</h3>
      Real-time word and line highlighting with auto-scroll, click-to-seek, per-track timing nudge, and 13 lyric sources including LRCLIB and Musixmatch.
    </td>
    <td width="50%" valign="top">
      <h3>Rooms (Listen Together)</h3>
      Synchronized group playback via 6-character code, QR code, or invite link — with shared queue, granular Host/DJ/Listener permissions, Pass-the-aux requests, vote-to-skip, and ephemeral room chat.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Discord Rich Presence</h3>
      Native Rust named-pipe Discord IPC showing live track, artist, artwork, timestamps, and interactive Room join invites directly from Discord.
    </td>
    <td width="50%" valign="top">
      <h3>Playlist Import</h3>
      Import playlists from Spotify or Apple Music via public link, text/CSV list, or isolated ephemeral WebView sign-in — matched automatically to YouTube Music.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Audio Engine &amp; Replay</h3>
      10-band equalizer, loudness leveling, crossfade with beat-aware Automix, skip silence, pitch-preserving speed control, sleep timer, output device picker, and weekly/monthly/yearly Replay stats &amp; share cards.
    </td>
    <td width="50%" valign="top">
      <h3>Deep Windows Integration</h3>
      Native media keys &amp; SMTC flyout with full-res cover art (<code>ByTuneMedia.exe</code>), taskbar thumbnail controls, close-to-tray, always-on-top Mini Player (PiP), Windows Credential Manager secrets, and signed in-app auto-updates.
    </td>
  </tr>
</table>

---

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/fullscreen.jpg" alt="Fullscreen Now Playing view" />
      <br /><sub><strong>Fullscreen Now Playing</strong> — artwork-tinted backdrop &amp; visualizer</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/lyrics.jpg" alt="Word-synced lyrics view" />
      <br /><sub><strong>Word-Synced Lyrics</strong> — live highlight &amp; click-to-seek</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/miniplayer.jpg" alt="Always-on-top Mini Player" />
      <br /><sub><strong>Mini Player (PiP)</strong> — resizable square &amp; compact bar</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/replay.jpg" alt="Replay listening stats" />
      <br /><sub><strong>Replay</strong> — listening streaks, top tracks &amp; shareable cards</sub>
    </td>
  </tr>
</table>

---

## Installation

Download the latest version from **[GitHub Releases](https://github.com/ItsDark008/ByTune/releases/latest)**:

| Installer | Notes |
| --- | --- |
| **`ByTune_<version>_x64-setup.exe`** *(Recommended)* | Per-user NSIS installer — no administrator rights required; supports signed in-app auto-updates. |
| **`ByTune_<version>_x64_en-US.msi`** | Standard Windows MSI package. |
| **`ByTune_<version>_amd64.AppImage`** *(Recommended on Linux)* | Any distribution, CachyOS and Arch included. Make it executable and open it; supports signed in-app auto-updates. |
| **`bytune-bin-<version>-1-x86_64.pkg.tar.zst`** | CachyOS and Arch: `sudo pacman -U ./bytune-bin-*.pkg.tar.zst` |
| **`ByTune_<version>_amd64.deb`** | Debian, Ubuntu, Mint. |
| **`ByTune-<version>-1.x86_64.rpm`** | Fedora, openSUSE. |
| **`ByTune_<version>_android.apk`** | Android 8 or later, phones and tablets (in releases that list it). Open it and allow your browser to install apps; install the next version over it to update. |

See [LINUX_BUILD.md](LINUX_BUILD.md) for how Linux differs, and what to do if something goes wrong. To build the Android app, see [ANDROID_BUILD_AND_QA.md](ANDROID_BUILD_AND_QA.md).

> [!TIP]
> **Windows SmartScreen:** Because installers are not code-signed with an EV certificate yet, Windows SmartScreen may show a one-time warning on first launch — click **More info → Run anyway**.

### Account Modes

- **Guest Mode (Default):** Works immediately with no account. Your library, playlists, settings, and Replay history stay 100% local on your PC.
- **Google Sign-in & Drive Sync (Optional):** Syncs your library and settings to the private `drive.appdata` folder in your own Google Drive via OAuth PKCE. See [PRIVACY.md](PRIVACY.md).
- **Rooms (Optional):** Requires signing in and a configured Supabase backend.

---

## Architecture

```text
Renderer UI (React 18 · TypeScript · Tailwind CSS · Zustand · Vite)
        │  window.bytune adapter (src/lib/tauri-bridge.ts)
        │  Tauri v2 IPC (invoke / listen)
Rust Core (src-tauri/src/)
  ├─ stream_proxy   local 127.0.0.1 HTTP Range proxy for YouTube & local audio
  ├─ sidecar        Node 24 SEA lifecycle, NDJSON-RPC bridge & Win32 Job Object
  ├─ window / pip   custom titlebar, Acrylic intro, tray, taskbar thumbbar & PiP
  ├─ auth_window    isolated ephemeral WebView2 for Spotify / Apple Music sign-in
  ├─ media          Windows SMTC helper (ByTuneMedia.exe) & media key routing
  ├─ discord_rpc    native Windows named-pipe Discord Rich Presence & Room invites
  ├─ files          localart:// protocol, native dialogs & OS file opener
  ├─ deeplink       bytune:// OAuth & Room invite deep links
  └─ updater        signed GitHub Releases auto-updater (ItsDark008/ByTune)
        │  NDJSON-RPC over stdio
Node 24 SEA Sidecar (backend/entry.ts + backend/services/)
  ├─ music-service  youtubei.js (InnerTube), BotGuard PO tokens, 13 lyric sources
  ├─ google-auth    Google OAuth PKCE + Drive appDataFolder sync
  ├─ supabase       Supabase client & Rooms v2 Realtime sync
  ├─ downloads      offline audio downloader & metadata tagger
  └─ local-library  local folder scanner & atomic JSON persistence
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for deeper technical details.

---

## Development

### Prerequisites

- **Windows 10/11 (x64)** with WebView2 Runtime (preinstalled on Windows 11 / updated Windows 10), or **Linux (x64)** with the packages in [LINUX_BUILD.md](LINUX_BUILD.md)
- **Node.js 24+** (required for sidecar runtime and Node SEA builds)
- **Rust stable** (`rustup`, `cargo`)

### Quick Start

```bash
git clone https://github.com/ItsDark008/ByTune.git
cd ByTune
npm install
npm run dev
```

`npm run dev` bundles the dev sidecar (`dist-sidecar/sidecar.cjs`) and launches Vite + Tauri v2. Without a `.env` file, the app runs in **guest-only** mode.

<details>
<summary><strong>Optional <code>.env</code> configuration (Google Drive Sync, Rooms &amp; Discord RPC)</strong></summary>

Create a `.env` file in the repository root (never commit it) or configure the same values as GitHub Repository Secrets for CI releases:

```env
BYTUNE_GOOGLE_CLIENT_ID=your-desktop-oauth-client-id.apps.googleusercontent.com
BYTUNE_GOOGLE_CLIENT_SECRET=your-desktop-oauth-client-secret
BYTUNE_SUPABASE_URL=https://your-project-ref.supabase.co
BYTUNE_SUPABASE_KEY=sb_publishable_your_key_here
BYTUNE_DISCORD_CLIENT_ID=your-18-digit-discord-app-id
```

> **Important:** `BYTUNE_SUPABASE_URL` must be the base project URL (`https://<project-ref>.supabase.co`) **without** `/rest/v1`.

#### Supabase setup for Rooms
1. In the Supabase SQL Editor, run [`supabase/schema.sql`](supabase/schema.sql) followed by the migrations in [`supabase/migrations/`](supabase/migrations/) in order (`0001` through `0008-rooms-v2.sql`).
2. If **"Grant API access to new tables automatically"** is disabled on your project, also run:
   ```sql
   GRANT USAGE ON SCHEMA public TO anon, authenticated;
   GRANT SELECT, INSERT, UPDATE ON public.profiles, public.user_data TO authenticated;
   ```
3. In **Authentication → Providers → Google**, enable Google with the same Desktop OAuth Client ID/Secret and enable **Skip nonce checks**.

</details>

<details>
<summary><strong>Tests, typecheck &amp; local build commands</strong></summary>

```bash
npm run typecheck                                # TypeScript type check
npm test                                         # Node unit test suite
cargo check --manifest-path src-tauri/Cargo.toml # Rust compile check
cargo test --manifest-path src-tauri/Cargo.toml  # Rust unit tests
npm run build                                    # Production Vite + dev sidecar bundle
npm run dist:local                               # Full local Tauri v2 + Node 24 SEA build
```

</details>

---

## Privacy

ByTune collects **no telemetry or analytics**. Your library and listening history stay on your machine, or in your own Google Drive `appDataFolder` if you opt in to Google Sign-in. Read the full [Privacy Policy](PRIVACY.md).

## Credits & License

- **Upstream project:** [rishiteja21/ByTune](https://github.com/rishiteja21/ByTune) — Copyright © 2026 Rishiteja Thabeti and contributors.
- **Tauri v2 fork:** maintained at [ItsDark008/ByTune](https://github.com/ItsDark008/ByTune).
- **License:** **GNU General Public License v3.0** — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

<sub>ByTune is not affiliated with or endorsed by YouTube, Google, Spotify, Apple, or Discord.</sub>

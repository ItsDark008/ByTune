# ByTune (Tauri v2 Fork)

![ByTune desktop music player — home feed with Jump back in, library sidebar, now-playing panel and player bar](docs/screenshots/home.jpg)

> **Unofficial Tauri v2 fork** of [rishiteja21/ByTune](https://github.com/rishiteja21/ByTune), completely migrated from Electron to **Tauri v2 + Rust + a Node 24 SEA sidecar** with lower memory usage and smaller installers, while preserving the full UI, features, and GPL-3.0 license of the upstream project.

**ByTune is a free, open-source desktop music player for Windows and Linux: the YouTube Music catalog and your own local audio files in one app, with no ads, no subscription, and word-synced lyrics.** Import public Spotify or Apple Music playlists, listen together with friends in Rooms, and enjoy a native desktop experience with a mini player, fullscreen view, media keys, and Replay listening stats.

**[Download](https://github.com/ItsDark008/ByTune/releases/latest)** · **[Releases](https://github.com/ItsDark008/ByTune/releases)** · **[Privacy Policy](PRIVACY.md)** · **[Architecture](docs/ARCHITECTURE.md)** · **[Upstream Project](https://github.com/rishiteja21/ByTune)** · **[License](#license)**

[![Latest release](https://img.shields.io/github/v/release/ItsDark008/ByTune?label=release&color=a8324a)](https://github.com/ItsDark008/ByTune/releases/latest)
[![Build status](https://img.shields.io/github/actions/workflow/status/ItsDark008/ByTune/release.yml?branch=main&label=build)](https://github.com/ItsDark008/ByTune/actions/workflows/release.yml)
[![Downloads](https://img.shields.io/github/downloads/ItsDark008/ByTune/total?label=downloads&color=a8324a)](https://github.com/ItsDark008/ByTune/releases)
[![License](https://img.shields.io/github/license/ItsDark008/ByTune?color=a8324a)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20%C2%B7%20Linux-1f6f5c)](#installation)

---

## Platform availability

Official prebuilt releases from this fork currently target **Windows (x64)** and **Linux (x64)**. Automated macOS CI builds are not provided at this time.

## Highlights

- **Tauri v2 + Rust core** — replaces Electron with the OS native WebView (WebView2 on Windows, WebKitGTK on Linux), a Rust loopback stream proxy with HTTP Range support, native dialogs, deep links (`bytune://`), and a lightweight Node 24 Single Executable Application (SEA) sidecar for InnerTube/YouTube Music.
- **YouTube Music on the desktop** — personalized home feed, Explore (moods, genres, podcasts), and full search across songs, videos, albums, artists, and playlists, with no account required.
- **Word-synced lyrics** — current word and line highlighted in time with playback, auto-scrolling, click-to-seek, 13 lyric sources (including LRCLIB and Musixmatch), and per-song timing nudge.
- **Rooms (Listen Together)** — listen in sync with up to 10 people using a 6-character code or invite link, with shared queue and host-only control toggle.
- **Spotify & Apple Music playlist import** — paste a public playlist link or song list (`Artist - Title`, CSV) and ByTune matches each track on YouTube Music.
- **Local music library & offline downloads** — import folders (MP3, M4A/AAC, FLAC, WAV, OGG, Opus) with embedded tags/artwork and non-music filtering; save streaming tracks offline.
- **Fullscreen Now Playing & Mini Player (PiP)** — artwork-tinted fullscreen view, live visualizer, and an always-on-top resizable mini player that folds into a compact bar.
- **Audio & Replay** — 10-band equalizer, volume leveling, crossfade with beat-aware Automix, skip silence, pitch-preserving playback speed, sleep timer, output device picker, and weekly/monthly/yearly Replay stats.
- **OS integrations** — Windows media keys & SMTC flyout (`ByTuneMedia.exe`), Windows taskbar thumbnail controls, close-to-tray, OS keyring-backed secret storage, and Linux MPRIS media controls.

## Installation

### Download prebuilt installers

Download the latest release from [ItsDark008/ByTune Releases](https://github.com/ItsDark008/ByTune/releases/latest):

| Platform | Packages |
|---|---|
| **Windows 10/11 (x64)** | `ByTune_<version>_x64-setup.exe` (NSIS installer) · `ByTune_<version>_x64_en-US.msi` |
| **Linux (x64)** | `ByTune_<version>_amd64.AppImage` · `ByTune_<version>_amd64.deb` · `ByTune-<version>-1.x86_64.rpm` |

- **Windows:** the NSIS installer installs per-user by default without administrator rights. Because installers are not code-signed yet, Windows SmartScreen may prompt once on first run (**More info → Run anyway**).
- **Linux:**
  - Debian / Ubuntu / Mint / Pop!_OS: `sudo apt install ./ByTune_<version>_amd64.deb`
  - Fedora / RHEL / openSUSE: `sudo dnf install ./ByTune-<version>-1.x86_64.rpm`
  - Any distribution: `chmod +x ByTune_<version>_amd64.AppImage && ./ByTune_<version>_amd64.AppImage`

### Modes & optional accounts

- **Guest mode (default):** works immediately with no sign-in. Your library, playlists, settings, and Replay history stay locally on your computer.
- **Google Sign-in & Drive Sync (optional):** signs in with Google OAuth (PKCE) and syncs your library and settings through the hidden `drive.appdata` folder in your own Google Drive. See [PRIVACY.md](PRIVACY.md) for details.
- **Rooms (optional):** requires Google Sign-in and a configured Supabase backend.

## Architecture

```
Renderer UI (React 18 · TypeScript · Tailwind CSS · Zustand · Vite)
        │  Transparent window.bytune adapter (src/lib/tauri-bridge.ts)
        │  Tauri v2 IPC (invoke / listen)
Rust Core (src-tauri/src/)
  ├─ stream_proxy   local 127.0.0.1 HTTP Range proxy for YouTube & local audio
  ├─ sidecar        Node 24 SEA lifecycle, NDJSON-RPC bridge & Windows Job Object
  ├─ window / pip   custom titlebar, tray, taskbar thumbbar, PiP & activity tracking
  ├─ auth_window    isolated ephemeral WebView for Spotify/Apple Music auth
  ├─ media          Windows SMTC helper (ByTuneMedia.exe) & media key routing
  ├─ files          localart:// protocol, native file/folder dialogs & opener
  ├─ deeplink       bytune:// OAuth & Room invite deep links
  └─ updater        GitHub Releases update check (ItsDark008/ByTune)
        │  NDJSON-RPC over stdio
Node 24 SEA Sidecar (backend/entry.ts + backend/services/)
  ├─ music-service  youtubei.js (InnerTube), BotGuard PO tokens (po-token.ts), lyrics
  ├─ google-auth    Google OAuth PKCE + Drive appDataFolder sync (drive.ts)
  ├─ supabase       Supabase client & Rooms auth/realtime (rooms.ts, rooms-auth.ts)
  ├─ downloads      offline audio downloader & tagger
  └─ local-library  local folder scanner & persist JSON store
```

Shared pure modules and types live in `src/shared/`, while all Node backend services live in `backend/services/`.

## Development

### Prerequisites

- **Node.js 24+** (required for SEA builds and sidecar runtime)
- **Rust stable** (`rustup`, `cargo`)
- **Linux build dependencies** (Ubuntu/Debian):
  ```bash
  sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libasound2-dev libssl-dev libxdo-dev build-essential
  ```

### Run locally

```bash
git clone https://github.com/ItsDark008/ByTune.git
cd ByTune
npm install
npm run dev
```

`npm run dev` bundles the sidecar (`dist-sidecar/sidecar.cjs`) and launches Vite + Tauri v2 in development mode. Without a `.env` file, the app runs in **guest-only** mode.

### Optional `.env` configuration (Google Drive Sync & Rooms)

Create a `.env` file in the repository root (never commit it) or configure the same variables as GitHub Repository Secrets for release builds:

```env
BYTUNE_GOOGLE_CLIENT_ID=your-desktop-oauth-client-id.apps.googleusercontent.com
BYTUNE_GOOGLE_CLIENT_SECRET=your-desktop-oauth-client-secret
BYTUNE_SUPABASE_URL=https://your-project-ref.supabase.co
BYTUNE_SUPABASE_KEY=sb_publishable_your_key_here
```

> **Important:** `BYTUNE_SUPABASE_URL` must be the base Supabase project URL (`https://<project-ref>.supabase.co`) **without** `/rest/v1` at the end.

#### Setting up Supabase for Rooms

1. In the Supabase SQL Editor, run [`supabase/schema.sql`](supabase/schema.sql) followed by the migrations in [`supabase/migrations/`](supabase/migrations/) in order (`0001` through `0007`).
2. If your Supabase project was created with **"Grant API access to new tables automatically"** disabled, also run:
   ```sql
   GRANT USAGE ON SCHEMA public TO anon, authenticated;
   GRANT SELECT, INSERT, UPDATE ON public.profiles, public.user_data TO authenticated;
   ```
3. In **Authentication → Providers → Google**, enable Google, enter the same Desktop OAuth Client ID and Client Secret, and enable **Skip nonce checks**.

### Tests & checks

```bash
npm run typecheck                                # TypeScript type checking
npm test                                         # Unit tests (Node test runner)
cargo check --manifest-path src-tauri/Cargo.toml # Rust compile check
cargo test --manifest-path src-tauri/Cargo.toml  # Rust unit tests
npm run build                                    # Production Vite + dev sidecar bundle
npm run dist:local                               # Full local Tauri v2 + Node 24 SEA build
```

## Privacy

ByTune has no telemetry or analytics. Your listening data stays on your device, or in your own Google Drive `appDataFolder` if you choose to sign in with Google. Read the full [Privacy Policy](PRIVACY.md).

## Credits & License

- **Upstream project:** [rishiteja21/ByTune](https://github.com/rishiteja21/ByTune) — Copyright © 2026 Rishiteja Thabeti and contributors.
- **Tauri v2 fork:** maintained at [ItsDark008/ByTune](https://github.com/ItsDark008/ByTune).
- **License:** Licensed under the **GNU General Public License v3.0** (see [LICENSE](LICENSE)). Third-party notices are listed in [NOTICE](NOTICE).

ByTune is not affiliated with or endorsed by YouTube, Google, Spotify, or Apple.

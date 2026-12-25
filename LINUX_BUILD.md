# ByTune on Linux

## Packages

| File | For |
|---|---|
| `bytune-bin-<version>-1-x86_64.pkg.tar.zst` | CachyOS, Arch, Manjaro, EndeavourOS (recommended there) |
| `ByTune_<version>_amd64.deb` | Debian, Ubuntu, Mint, Pop!_OS |
| `ByTune-<version>-1.x86_64.rpm` | Fedora, openSUSE |
| `ByTune_<version>_amd64.AppImage` | any other distribution, no install |

On CachyOS and Arch:

```bash
sudo pacman -U ./bytune-bin-*-x86_64.pkg.tar.zst
```

Prefer the package to the AppImage wherever there is one: it uses the system's WebKitGTK, GStreamer and
graphics drivers, which on a rolling distribution are newer than, and matched to, what an AppImage carries.
Only the AppImage updates itself; the packages open the release page when there's a new version.

## How it's built and tested

[`.github/workflows/linux.yml`](.github/workflows/linux.yml) builds everything on Ubuntu 22.04 (so it also
starts on older systems), then installs and starts each package in a container of its own distribution:
CachyOS under KWin and PipeWire, Ubuntu and Fedora under X11 and Weston. It runs on pull requests, and
`release.yml` runs it for a release, which isn't published unless it passes.

[`scripts/linux-smoke.sh`](scripts/linux-smoke.sh) is the check: the window opens, a song opened from the
file manager is really heard (it records the speaker), a second launch goes to the running copy, closing
leaves no process behind, and nothing is logged as an error.

```bash
scripts/linux-smoke.sh x11 /tmp/out bytune       # or wayland, kwin
```

Building on a Linux machine takes Node 24, Rust and, on Ubuntu, the packages listed in `linux.yml`:

```bash
npm ci
npm run dist:local   # into src-tauri/target/release/bundle/
```

The Tauri settings that differ from Windows are in `src-tauri/tauri.linux.conf.json`. The sidecar must never
be stripped: Node looks for the app's code in a section that `strip` damages.

## How it differs from Windows

- **Closing the window quits.** There's no tray icon to hide into: GNOME shows none without an extension.
- **Media keys and media controls** come from WebKitGTK's MPRIS support.
- **Sign-ins** are encrypted with a key kept in the desktop's wallet (KWallet or GNOME Keyring).
- **The mini player** stays on top under X11. Wayland leaves that to the desktop: on KDE, right-click its
  title in the task bar, then More Actions, Keep Above Others.
- **Live blur** behind menus is replaced by solid dark surfaces, which WebKitGTK draws far faster.

## When something goes wrong

The log is `~/.local/share/ByTune/logs/bytune-linux.log` (`$XDG_STATE_HOME/bytune/bytune-linux.log` where
that's set). It holds no links' parameters, tokens or cookies.

ByTune sets these before it starts; set one yourself to override it:

| Variable | Set to | When |
|---|---|---|
| `WEBKIT_DISABLE_DMABUF_RENDERER` | `1` | Wayland, or an NVIDIA driver (blank window otherwise). `BYTUNE_LINUX_DMABUF=1` leaves it alone |
| `__NV_DISABLE_EXPLICIT_SYNC` | `1` | NVIDIA on Wayland ("Error 71" otherwise) |
| `MANGOHUD` / `DISABLE_MANGOHUD` | `0` / `1` | always, unless `BYTUNE_ALLOW_MANGOHUD=1` |

If the window stays blank or flickers, try `GDK_BACKEND=x11 bytune`, then
`WEBKIT_DISABLE_COMPOSITING_MODE=1 bytune`.

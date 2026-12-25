#!/usr/bin/env bash
# Starts an installed or packaged ByTune on a virtual screen and checks what only a real run shows:
# the window draws, a song opened from the file manager comes out of the speakers, a second launch
# goes to the running copy, and closing the window leaves no process behind.
#
#   scripts/linux-smoke.sh <x11|wayland|kwin> <output folder> <command> [arguments…]
#
# Needs: dbus-run-session, Xvfb + openbox + wmctrl + import (x11), weston or kwin_wayland,
# pipewire + wireplumber + pipewire-pulse (or pulseaudio), pactl, parec, ffmpeg.
set -uo pipefail

MODE=$1
OUT=$(mkdir -p "$2" && cd "$2" && pwd)
shift 2

if [ -z "${BYTUNE_SMOKE_INNER:-}" ]; then
  export BYTUNE_SMOKE_INNER=1
  SCRATCH=$(mktemp -d)
  trap 'rm -rf "$SCRATCH"' EXIT
  export HOME=$SCRATCH/home XDG_RUNTIME_DIR=$SCRATCH/run
  export XDG_DATA_HOME=$HOME/.local/share XDG_CONFIG_HOME=$HOME/.config
  export XDG_CACHE_HOME=$HOME/.cache XDG_STATE_HOME=$HOME/.local/state
  mkdir -p "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME"
  mkdir -m 700 "$XDG_RUNTIME_DIR"
  unset DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS
  dbus-run-session -- "$0" "$MODE" "$OUT" "$@"
  exit $?
fi

LOG=$XDG_STATE_HOME/bytune/bytune-linux.log
STARTED=()
FAILED=0
pass() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; FAILED=1; }
wait_for() { # seconds, command…
  local end=$((SECONDS + $1)); shift
  until "$@" >/dev/null 2>&1; do
    [ $SECONDS -ge $end ] && return 1
    sleep 0.3
  done
}
cleanup() {
  cp "$LOG" "$OUT/bytune-linux.log" 2>/dev/null
  for pid in "${STARTED[@]}"; do kill "$pid" 2>/dev/null; done
  wait 2>/dev/null
}
trap cleanup EXIT

# ---- a speaker that can be recorded ----
if command -v wireplumber >/dev/null; then
  for server in pipewire wireplumber pipewire-pulse; do
    "$server" >>"$OUT/sound.log" 2>&1 &
    STARTED+=($!)
    sleep 0.5
  done
  wait_for 10 pactl info && pactl load-module module-null-sink media.class=Audio/Sink sink_name=speaker >/dev/null
  wait_for 5 pactl set-default-sink speaker || fail "the sound server didn't start"
else
  pulseaudio --daemonize=no --exit-idle-time=-1 -n \
    -L "module-native-protocol-unix" -L "module-null-sink sink_name=speaker" >"$OUT/sound.log" 2>&1 &
  STARTED+=($!)
  wait_for 10 pactl info || fail "the sound server didn't start"
fi

# ---- a screen ----
case $MODE in
  x11)
    export XDG_SESSION_TYPE=x11
    exec 7>"$XDG_RUNTIME_DIR/display"
    Xvfb -displayfd 7 -screen 0 1440x900x24 >"$OUT/xvfb.log" 2>&1 &
    STARTED+=($!)
    wait_for 10 test -s "$XDG_RUNTIME_DIR/display"
    DISPLAY=:$(cat "$XDG_RUNTIME_DIR/display"); export DISPLAY
    openbox >/dev/null 2>&1 &
    STARTED+=($!)
    ;;
  wayland)
    export XDG_SESSION_TYPE=wayland
    weston --backend=headless --renderer=gl --width=1440 --height=900 --idle-time=0 --socket=wayland-smoke --debug >"$OUT/weston.log" 2>&1 &
    STARTED+=($!)
    export WAYLAND_DISPLAY=wayland-smoke
    ;;
  kwin)
    export XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=KDE
    kwin_wayland --virtual --width 1440 --height 900 --no-lockscreen --socket wayland-smoke >"$OUT/kwin.log" 2>&1 &
    STARTED+=($!)
    export WAYLAND_DISPLAY=wayland-smoke
    ;;
  *) echo "unknown mode $MODE"; exit 2 ;;
esac
[ "$MODE" = x11 ] || wait_for 15 test -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" || fail "the compositor didn't start"

# ---- first launch, with a song ----
SONG="$HOME/Prova è così.${SMOKE_FORMAT:-mp3}"
ffmpeg -v error -y -f lavfi -i "sine=frequency=440:duration=90" -metadata title="Smoke test" "$SONG" </dev/null
"$@" "$SONG" >"$OUT/app.log" 2>&1 &
APP=$!
STARTED+=("$APP")

if wait_for 40 grep -q "ByTune v" "$LOG"; then pass "started"; else fail "no start-up entry in the log"; fi

loud() {
  timeout 3 parec -d speaker.monitor --rate=44100 --channels=2 --format=s16le >"$OUT/speaker.raw" 2>/dev/null
  ffmpeg -v info -f s16le -ar 44100 -ac 2 -i "$OUT/speaker.raw" -af volumedetect -f null - 2>&1 </dev/null |
    awk '/mean_volume/ { ok = ($5 > -50) } END { exit !ok }'
}
if wait_for 45 loud; then pass "the opened song is heard"; else fail "silence"; fi
ffmpeg -v error -y -f s16le -ar 44100 -ac 2 -i "$OUT/speaker.raw" "$OUT/speaker.wav" </dev/null
rm -f "$OUT/speaker.raw"
kill -0 "$APP" 2>/dev/null && pass "still running" || fail "the app ended on its own"

sleep 6 # past the intro, for the picture
# Without it every frame lags; the file would be there if the page had never said it was drawn.
if grep -q "dmabuf_disabled=unset" "$LOG" && [ ! -e "${LOG%/*}/gpu-start" ]; then
  pass "drawn on WebKit's fast path"
else
  fail "WebKit's fast path is off, or the page wasn't drawn"
fi
case $MODE in
  x11) import -window root "$OUT/screen.png" ;;
  wayland) (cd "$OUT" && weston-screenshooter >/dev/null 2>&1) ;;
  # No picture under KWin: without a graphics card its own screenshot plugin crashes it.
esac

SCREEN=${STARTED[-2]}
[ "$MODE" = x11 ] || kill -0 "$SCREEN" 2>/dev/null || fail "the compositor ended while the song played"

# ---- second launch: handed to the first, then exits ----
if timeout 20 "$@" "bytune://room/SMOKE" >"$OUT/second.log" 2>&1; then
  pass "a second launch goes to the running copy"
else
  fail "a second launch didn't return"
fi

[ "$MODE" = x11 ] || kill -0 "$SCREEN" 2>/dev/null || fail "the compositor ended at the second launch"

# ---- close ----
# Everything this run started carries its own HOME.
leftovers() {
  local dir name
  for dir in /proc/[0-9]*; do
    name=$(cat "$dir/comm" 2>/dev/null)
    case $name in
      bytune* | MainThread | WebKit* | AppRun*) grep -qzxF "HOME=$HOME" "$dir/environ" 2>/dev/null && echo "$name(${dir#/proc/})" ;;
    esac
  done
}
close_app() {
  if [ "$MODE" = x11 ]; then
    wmctrl -x -c bytune.Bytune
  else
    # An AppImage's own process is only a wrapper: signal the app itself.
    for app in $(leftovers | sed -n 's/^bytune(\(.*\))$/\1/p'); do kill -TERM "$app" 2>/dev/null; done
  fi
}
gone() { [ -z "$(leftovers)" ]; }
close_app
if wait_for 15 gone; then pass "nothing left running"; else fail "left running: $(leftovers | tr '\n' ' ')"; fi

# ---- opened again: the last song goes on from where it was ----
if [ "$MODE" = x11 ]; then
  saved=$(find "$XDG_DATA_HOME" -name 'player*.json' -exec cat {} + 2>/dev/null | grep -oE '"position": *[0-9]+' | tail -1 | grep -oE '[0-9]+$')
  if [ "${saved:-0}" -ge 3 ]; then pass "closing saved the position (${saved}s)"; else fail "closing lost the position (${saved:-none})"; fi
fi
"$@" "$SONG" >"$OUT/app-again.log" 2>&1 &
APP=$!
STARTED+=("$APP")
if wait_for 45 loud; then pass "the song is heard after a restart"; else fail "silence after a restart"; fi
# Now and then a page process of WebKit hangs instead of quitting: hang it here, the app has to end it.
# Only under x11, where the window is closed; elsewhere the app is killed and has no say.
if [ "$MODE" = x11 ]; then
  pages=$(leftovers | sed -n 's/^WebKitWebProces(\(.*\))$/\1/p')
  [ -n "$pages" ] && kill -STOP $pages || fail "no WebKit page process found"
fi
close_app
if wait_for 15 gone; then pass "nothing left running after a restart"; else fail "left running after a restart: $(leftovers | tr '\n' ' ')"; fi

# A stall is only a slow machine, which a virtual one without a graphics card is.
if grep -E '\[panic\]|renderer:' "$LOG" | grep -v ':stall\]'; then fail "errors in the log"; else pass "no errors in the log"; fi
exit $FAILED

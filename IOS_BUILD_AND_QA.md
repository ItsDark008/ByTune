# ByTune iOS & iPadOS — Guida Build, Sideloading & QA

Questa guida copre lo sviluppo quotidiano da PC Windows, la generazione del pacchetto `.ipa` tramite GitHub Actions (senza bisogno di un Mac locale) e la checklist di QA su iPhone e iPad fisici.

---

## 1. Anteprima Live da PC (sviluppo quotidiano)

L'app web + il bridge simulato si testano direttamente su Windows con hot-reload:

```powershell
# Avvia Vite + preview server + apertura anteprima device (iPhone / iPad)
npm run preview:ios

# Espone anche sulla rete Wi-Fi locale per testare da Safari su iPhone/iPad reali
npm run preview:ios:lan
```

Nel pannello `DevicePreviewShell` puoi passare al volo tra:
- **320 px** (iPad Slide Over)
- **375 px** (iPhone SE)
- **393 px** (iPhone 16 Pro)
- **820 px** (iPad Portrait / Split View)
- **1180 px** (iPad Landscape)

---

## 2. Generare l'`.ipa` su GitHub Actions

Il workflow [ios-build.yml](file:///c:/dev/ByTune/.github/workflows/ios-build.yml) gira su runner macOS pinned (`macos-15` di default, con opzioni `macos-26`, `xcode-27`, `macos-26-intel` e `macos-15-intel` per evitare code) e usa cache per `npm`, Cargo/Rust (`aarch64-apple-ios`), SwiftPM e `DerivedData`.

1. Vai su **GitHub → Actions → Build iOS (.ipa) → Run workflow**.
2. Scegli i parametri:
   - **runner:** `macos-15` *(consigliato)*, `macos-26`, `xcode-27`, `macos-26-intel` oppure `macos-15-intel`
   - **build_mode:**
     - `unsigned` *(default)* → genera `ByTune-iOS-unsigned.ipa` per **AltStore / SideStore / TrollStore**
     - `signed` → genera `ByTune-iOS-signed.ipa` (richiede i secret Apple Developer)
     - `testflight` → firma e carica su TestFlight via App Store Connect API Key
3. Al termine (~10–25 min alla prima run, molto meno con cache calda), scarica l'artifact **`ByTune-iOS-unsigned-macos-15`** dalla pagina del run.

> **Nota:** Se scegli `signed` o `testflight` senza aver configurato i secret Apple, la pipeline emette un warning e ripiega automaticamente sul build `unsigned`.

---

## 3. Installare l'`.ipa` unsigned su iPhone / iPad

### AltStore / SideStore (iOS 16+)
1. Scarica ed estrai `ByTune-iOS-unsigned.ipa` dallo zip dell'artifact.
2. Invia il file `.ipa` su iPhone/iPad (iCloud Drive, Telegram Saved Messages, server locale o AirDrop).
3. Apri **AltStore** (o **SideStore**) → **My Apps → `+`** → seleziona `ByTune-iOS-unsigned.ipa`.
4. Attendi firma e installazione; con account Apple gratuito l'app va rinnovata ogni 7 giorni (automatico in background con SideStore).

### TrollStore (se supportato dal dispositivo)
1. Condividi `ByTune-iOS-unsigned.ipa` direttamente verso **TrollStore**.
2. Installa in modo permanente senza scadenza di 7 giorni.

---

## 4. GitHub Secrets opzionali

Aggiungili in **Settings → Secrets and variables → Actions** solo quando ti servono:

| Secret | Scopo | Obbligatorio per |
| :--- | :--- | :--- |
| `BYTUNE_SUPABASE_URL` | URL progetto Supabase (Rooms, Auth, Sync) | Rooms / Cloud Sync |
| `BYTUNE_SUPABASE_KEY` | Anon key Supabase | Rooms / Cloud Sync |
| `BYTUNE_GOOGLE_IOS_CLIENT_ID` | OAuth Client ID iOS (Google Cloud) | Google Sign-In iOS |
| `BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID` | Schema URL invertito (`com.googleusercontent.apps.XXX`) | Callback `ASWebAuthenticationSession` |
| `APPLE_CERTIFICATE_BASE64` | Certificato `.p12` codificato base64 | `signed` / `testflight` |
| `APPLE_CERTIFICATE_PASSWORD` | Password del `.p12` | `signed` / `testflight` |
| `APPLE_PROVISIONING_PROFILE_BASE64` | Profilo `.mobileprovision` base64 | `signed` / `testflight` |
| `APPLE_TEAM_ID` | Team ID Apple Developer (10 caratteri) | `signed` / `testflight` |
| `APP_STORE_CONNECT_API_KEY_ID` | Key ID API App Store Connect | `testflight` |
| `APP_STORE_CONNECT_ISSUER_ID` | Issuer ID API App Store Connect | `testflight` |
| `APP_STORE_CONNECT_API_KEY_P8` | Contenuto chiave `.p8` | `testflight` |

> Se `BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID` non è impostato, [configure-ios-plist.mjs](file:///c:/dev/ByTune/scripts/configure-ios-plist.mjs) **non** inserisce stringhe vuote o placeholder `$(...)` in `Info.plist`.

---

## 5. Checklist QA su dispositivo fisico

- **Avvio & Aspetto:**
  - [ ] Nessun flash bianco all'avvio (`LaunchScreen.storyboard` scuro `#0a0a0a`).
  - [ ] Safe Area, Dynamic Island e home indicator rispettati su iPhone.
  - [ ] Su iPad: orientamento Portrait/Landscape, sidebar inline collassabile full-height, **Split View** e **Slide Over** (`UIRequiresFullScreen = false`).
- **Riproduzione & Background (`bytune-audio`):**
  - [ ] Stream YouTube/Music fluido con seek avanti/indietro.
  - [ ] **Schermo bloccato (>3 brani di fila):** l'avanzamento automatico funziona anche quando `WKWebView` va in sospensione (`MobileQueueCache` + pre-arming Swift).
  - [ ] Controlli Lockscreen / Control Center (play/pause, next, prev, scrubbing, copertina).
  - [ ] AirPlay / Bluetooth dal pulsante **Cast** in `PlayerBar`.
  - [ ] Rimozione cuffie / disconnessione Bluetooth mette subito in pausa (`route-unplug`).
  - [ ] Interruzione chiamata / sveglia mette in pausa e riprende solo se `shouldResume`.
  - [ ] EQ 10 bande + auto-headroom + LUFS + crossfade / Automix senza clipping.
- **File Locali & Condivisione (`bytune-files`):**
  - [ ] Importazione cartella/file dall'app **File** (incl. riapertura dopo riavvio via security-scoped bookmarks).
  - [ ] Riproduzione file locali **`.ogg` / `.opus` / `.webm`** via streaming PCM `symphonia` (`&pcm=1`) con seek funzionante.
  - [ ] Salvataggio card **Replay** in **Foto** e copia negli appunti.
  - [ ] Deep link invito Room `bytune://room/CODE` apre direttamente la Room.
- **Auth (`bytune-auth`):**
  - [ ] Login Spotify (`sp_dc`) e Apple Music (`media-user-token`) via sheet `WKWebView` effimera.
  - [ ] Google OAuth PKCE via `ASWebAuthenticationSession` (se `BYTUNE_GOOGLE_IOS_*` configurati).
- **Note piattaforma:**
  - [ ] Discord Rich Presence è correttamente disabilitato su iOS (nessun errore o crash); gli inviti Room restano disponibili tramite Share Sheet + `bytune://room/CODE`.

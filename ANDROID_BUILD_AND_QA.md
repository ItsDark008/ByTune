# ByTune Android — Guida Build, Firma & QA

L'app Android (8.0 e successivi, telefoni e tablet) usa la stessa interfaccia e lo stesso backend mobile di iOS. Le parti native sono in Kotlin, dentro `src-tauri/plugins/bytune-*/android`; il progetto Gradle è in `src-tauri/gen/android`.

---

## 1. Compilare in locale

Servono Android Studio, un JDK 21, NDK `28.2.13676358` e i target Rust:

```powershell
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
```

```powershell
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
```

```powershell
$env:NDK_HOME = "$env:ANDROID_HOME\ndk\28.2.13676358"
```

`JAVA_HOME` deve indicare il JDK 21. Poi, per l'emulatore:

```powershell
npx tauri android build --apk --target x86_64
```

L'APK è in `src-tauri/gen/android/app/build/outputs/apk/universal/release/`. Senza la chiave di rilascio viene firmato con la chiave di debug: va bene per le prove, ma non può aggiornare un'app installata dalle release.

> Su Windows Tauri collega le librerie con link simbolici: attiva la **Modalità sviluppatore** nelle Impostazioni di Windows.

---

## 2. La chiave di firma

Va creata **una volta sola**. Android accetta un aggiornamento solo se è firmato con la stessa chiave: **se la perdi, chi ha l'app dovrà disinstallarla e reinstallarla**. Conservane una copia con la password fuori da GitHub.

```powershell
keytool -genkeypair -v -keystore bytune.jks -alias bytune -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=ByTune"
```

Per ottenere lo SHA-1 da dare a Google:

```powershell
keytool -list -v -keystore bytune.jks -alias bytune
```

Per copiare negli appunti il valore del secret:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$PWD\bytune.jks")) | Set-Clipboard
```

| Secret GitHub | Contenuto |
| :--- | :--- |
| `ANDROID_KEYSTORE_BASE64` | Il keystore in base64 |
| `ANDROID_KEYSTORE_PASSWORD` | La password del keystore (la stessa per la chiave) |
| `BYTUNE_GOOGLE_ANDROID_CLIENT_ID` | Client OAuth di tipo Android ([GOOGLE_DRIVE_SETUP.md](GOOGLE_DRIVE_SETUP.md)) |

Il workflow `android.yml` compila l'APK a ogni pull request; senza `ANDROID_KEYSTORE_BASE64` una release esce senza APK, e con quello servono anche gli altri due.

---

## 3. Checklist QA

- **Riproduzione**
  - [ ] Ricerca, riproduzione, seek, dissolvenza, equalizzatore.
  - [ ] Schermo spento per almeno 4 brani: la coda avanza da sola.
  - [ ] Notifica e schermata di blocco: play/pausa, avanti, indietro, posizione, copertina.
  - [ ] Una chiamata mette in pausa, e alla fine la musica riprende. Un'altra app che riproduce audio mette in pausa e basta.
  - [ ] Staccare le cuffie o il Bluetooth mette in pausa.
  - [ ] Il pulsante dell'uscita audio apre il selettore di sistema.
  - [ ] Togliere l'app dalle recenti ferma la musica e la notifica.
- **File**
  - [ ] Scelta di una cartella (memoria interna, scheda SD), scansione, riproduzione anche di `.ogg`/`.opus`/`.flac`.
  - [ ] Una cartella cloud mostra un errore chiaro.
  - [ ] Download nella cartella predefinita e in `Music`; riproduzione offline.
  - [ ] «Apri con ByTune» da un gestore file, ad app chiusa e ad app aperta.
  - [ ] Esportazione e importazione di una playlist; immagine Replay salvata in Galleria e copiata.
- **Accessi**
  - [ ] Google (anche annullando), Spotify, Apple Music.
  - [ ] Un link `bytune://room/CODICE` apre la Room.
- **Sistema**
  - [ ] Indietro chiude nell'ordine menu, Now Playing, testi, pagina; dalla prima pagina l'app va in background e la musica continua.
  - [ ] Barre di sistema, rotazione, tastiera, formato tablet.

Bluetooth, risparmio energetico dei produttori (Xiaomi, Samsung) e prestazioni si vedono solo su un telefono vero.

---

## 4. Limiti

- I download nella cartella predefinita si cancellano disinstallando l'app. Per tenerli, scegli una cartella dentro `Music` o `Download`: Android non lascia scrivere altrove.
- L'app non si aggiorna da sola: i nuovi APK sono nelle release GitHub.
- Niente Discord Rich Presence, Android Auto e widget.

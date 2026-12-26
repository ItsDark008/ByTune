# Ritmo — Google sign-in and Drive sync setup

Ritmo syncs each person's library through **their own Google Drive**, in a hidden folder only
Ritmo can open (the `drive.appdata` permission: Ritmo sees nothing else in the Drive). Nobody's
library sits on Ritmo's server any more, so sync costs nothing however many people use it.
Supabase stays for **Rooms**, and for Ritmo accounts until they close and move.

Do the steps below once. They take about 15 minutes.

---

## 1. Google Cloud: the sign-in

1. Open <https://console.cloud.google.com> and use the project that already holds the
   released desktop client; it may still show the app's former name. **Never move to a new
   project:** Drive's hidden app folder belongs to the project, so everyone's library would seem to
   disappear. Keep every sign-in client in it, phone and TV apps too. Only a separate installation
   with no users yet starts from **New project**. The web client behind Supabase's older
   Google sign-in may sit in another project; leave it there until accounts close.
2. **APIs & Services → Library → Google Drive API → Enable.**
3. **Google Auth Platform → Get started:** app name `Ritmo`, your support email, audience
   **External**, your contact email, agree to the Google API Services User Data Policy, **Create**.
4. **Google Auth Platform → Data access → Add or remove scopes**, tick these four, then **Update**
   and **Save** (`drive.appdata` isn't in the list: paste it under **Manually add scopes**):
   - `openid`
   - `.../auth/userinfo.email`
   - `.../auth/userinfo.profile`
   - `https://www.googleapis.com/auth/drive.appdata` ("See, create, and delete its own
     configuration data in your Google Drive"; Google lists it as non-sensitive, so no app
     verification is required)
5. **Google Auth Platform → Branding:** home page `https://github.com/TaxPhobiaDevs/Ritmo`, privacy policy
   `https://github.com/TaxPhobiaDevs/Ritmo/blob/main/PRIVACY.md`, terms
   `https://github.com/TaxPhobiaDevs/Ritmo/blob/main/LICENSE`, authorised domain
   `github.com`, **Save**. Publishing needs these. Leave the logo out: uploading one means
   submitting the app for Google's verification.
6. **Google Auth Platform → Audience → Publish app → Confirm**, so the status reads
   **In production**. While it says "Testing", only test users you add can sign in, and their
   sign-ins expire after 7 days. With only non-sensitive permissions, the 100-user cap doesn't apply.
7. **Google Auth Platform → Clients → Create client:** application type **Desktop app**, name
   `Ritmo desktop`, **Create**. Copy the **Client ID** and **Client secret** before closing that
   dialog: Google never shows the secret again (if it's lost, add a new secret to the client).
   Google treats a desktop app's secret as public (every copy of the app carries it); it still
   stays out of the repo.

8. **For the Android app, Create client** again: application type **Android**, package name
   `com.ritmo.music`, and the SHA-1 of the release key (`keytool -list -v -keystore ritmo.jks`).
   Then open the client's **Advanced settings** and turn on **Custom URI scheme**: Google leaves it
   off, and without it the browser can't hand the sign-in back to the app. There is no secret.
   A build signed with another key (a debug build) can't sign in with this client.

To check a client ID and secret pair without signing in, send Google's token endpoint a made-up
code: `invalid_grant` means the pair is right, `invalid_client` means it isn't.

## 2. The keys in your builds

- **`.env`** (never committed; see `.env.example`):

  ```
  RITMO_GOOGLE_CLIENT_ID=...apps.googleusercontent.com
  RITMO_GOOGLE_CLIENT_SECRET=...
  RITMO_GOOGLE_ANDROID_CLIENT_ID=...apps.googleusercontent.com
  ```

- **GitHub → Settings → Secrets and variables → Actions → New repository secret:** add
  `RITMO_GOOGLE_CLIENT_ID` and `RITMO_GOOGLE_CLIENT_SECRET`. The Mac build reads them.
  The Android build reads `RITMO_GOOGLE_ANDROID_CLIENT_ID`.
- A release build (`RITMO_RELEASE=1`) stops if they're missing (`scripts/build-main.mjs`), so no
  release ships without Google sign-in.

## 3. Supabase: Rooms, and the move

1. **SQL Editor → New query →** paste
   [`supabase/migrations/0006-user-data-delete.sql`](supabase/migrations/0006-user-data-delete.sql)
   **→ Run.** It lets an account delete its own synced rows once its library is in Drive, so the
   database shrinks as people move. It adds one permission and one policy, and is safe to re-run.
2. **The same way, run**
   [`supabase/migrations/0007-google-account-has-library.sql`](supabase/migrations/0007-google-account-has-library.sql).
   It adds a yes/no check, asked before any sign-in: does this Google account still have a library
   here from the old "Continue with Google"? So someone new never touches the server.
3. **Authentication → Sign In / Providers → Google → Client IDs:** add the **Desktop** client ID,
   the **iOS** one (`RITMO_GOOGLE_IOS_CLIENT_ID`) and the **Android** one
   (`RITMO_GOOGLE_ANDROID_CLIENT_ID`) after the Web one, separated by commas (web
   first). Rooms signs Drive accounts in with their Google sign-in (`signInWithIdToken`); an app
   whose client ID is missing here can't open Rooms ("Unacceptable audience in id_token" in its log).

## 4. The closing date

`src/lib/config.ts` → `ACCOUNTS_CLOSE`. Set it to about 60 days after the release that ships
Drive sync. Until then, Ritmo accounts keep syncing on Supabase, see the move card once each
launch, and can bring their library back with the old sign-in on the first screen. After it, the
app stops syncing through Supabase and hides the old sign-in (anyone who never moved still has
their library on their computer, and can still move it).

---

## How it works

| | |
| --- | --- |
| **Files in Drive** | `<store>.json.gz` per synced store (the same payloads Supabase held, gzipped) and `head.json`, whose properties hold each store's last change (`s.<store>`) and the display name (`n`). |
| **Speed** | Likes, playlists and settings upload ~1.5 s after a change; plays and stats every 7 minutes. Other devices look every 5 s while Ritmo is the active window, every 30 s while it isn't, and immediately when it becomes active, so it's up to date whenever someone looks at it. A look is one metadata read of `head.json` (5 Drive quota units); only a change starts a sync. |
| **Free limit** | Drive's free Standard tier never bills. It allows 1,000,000 quota units per minute per project. An open Ritmo uses about 45 a minute, so that's room for roughly 20,000 people with it open at the same moment. Over it, Google answers "slow down" and sync backs off; nothing breaks. |
| **Two devices at once** | Merges keep both sides (likes, playlists, history). If two devices create the same file at the same moment, the next sync folds the copies into one. |
| **Rooms** | Only when someone opens Rooms does Ritmo sign them in to Supabase, with their Google sign-in (or when an old Google account's library is found, below). No password or second account. A Google account that had a Ritmo account lands in that same account. |
| **The move** | The newest copy comes down from Supabase, the person signs in with Google, their library becomes the Drive account's as it is, goes up to Drive, and only then is the Supabase copy deleted (rule 0006). Until accounts close, anything an older Ritmo on another computer uploads to Supabase is brought in at launch. |
| **Old Google accounts** | Until accounts close, signing in with Google on the first screen first asks Supabase, without signing in, whether that Google account still has a library there from the old "Continue with Google" (migration 0007). On a yes, Ritmo signs in, merges that library in, sends it up to Drive, and then deletes it there, like a move; later uploads from older computers keep coming in at launch. On a no, nothing on Supabase is touched. If Supabase can't answer, the next launch asks again. Username accounts still come back through "Bring your library". |
| **Sign-out** | Forgets the Google tokens on this computer. It doesn't revoke Ritmo at Google, which would sign the person out everywhere; they can remove Ritmo in their Google Account whenever they like. |

## Try it without Google

```bash
node tests/fixtures/fake-google.mjs 9555
```

Then run the dev app with `RITMO_DEV_GOOGLE=http://127.0.0.1:9555`. Dev builds only (packaged
builds ignore it): sign-in completes by itself after 2.5 s, and Drive lives in that process's memory.

## After the closing date

- Delete what's left of the old copies in the SQL Editor: `delete from public.user_data;`
- In a later release, the username sign-in and the Supabase sync code can go.

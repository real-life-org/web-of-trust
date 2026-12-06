# Releasing

Wie aus diesem Repo veröffentlichte Artefakte werden. Zwei Ausgänge, zwei getrennte Wege:

- die **npm-Pakete** der zweiten Generation (`@web_of_trust/*`, für den Real Life Stack und externe
  Entwickler): **release-please**, Release-PR mergen;
- die **App** (Web of Trust, Version 3 in `apps/wot-v3`, für Nutzer auf Web, F-Droid, App Store,
  Play, Obtainium): **von Hand**, mit einem `app-v3.x.y`-Tag.

Die Gen-2-App in `apps/demo` (Version 0.x) ist abgelöst. Sie ist keine release-please-Komponente
mehr, `build-on-tag` lehnt `app-v0.*` bis `app-v2.*` ab, und es gibt keine Gen-2-OTA-Bundles mehr.

---

## Das Gesamtbild

```
Merge auf main
  → deploy.yml: Landing, v3-Web-App (/app/), Simulator (/simulator/), Hinweisseite /demo/
  → release-please pflegt EINE Release-PR (nur Pakete)
       → du mergst sie → Paket-Tags core-v* / adapter-yjs-v* / … → publish.yml (Dispatch) → npm

App-Release (von Hand)
  → Tag app-v3.x.y auf main → build-on-tag: AAB + APK (Android), IPA → TestFlight (iOS)
  → Signierdienst wot-release: F-Droid + GitHub-Release, auf Wunsch Play

Live-Update der App (von Hand)
  → Tag ota-v3-<n> auf main → ota-v3.yml: ZIPs → wot-release signiert → Release ota-v3-<n>
  → deploy.yml stellt die Zeiger unter web-of-trust.de/updates/<kanal>/latest.json
```

Die App baut keines der Gen-2-Pakete ein; ein Paket-Release löst kein App-Release aus und umgekehrt.

> **`scripts/release/test-release-cascade.mjs`** prüft bei jedem PR (Job `release-cascade` in
> `ci.yml`): `node-workspace` aktiv, jede `workspace:*`-Abhängigkeit einer Komponente ist selbst eine
> `node`-Komponente, Manifest und `package.json` stimmen überein, und kein Weg führt zur Gen-2-App
> (keine App-Komponente, kein App-Anstoß in `release-please.yml`, `build-on-tag` bricht unter
> `app-v3` ab). Lokal: `node scripts/release/test-release-cascade.mjs`.

---

## Was wodurch ausgelöst wird

| Ereignis | Läuft |
|---|---|
| **Merge auf `main`** (App-/Paket-Pfade) | `deploy.yml` → Landing, v3-Web-App (`/app/`), Simulator (`/simulator/`), Hinweisseite unter `/demo/` (die Gen-2-Demo ist abgelöst und wird nicht gebaut); keine neuen Gen-2-OTA-Bundles, die letzten OTA-Zeiger der 0.x-Apps werden unverändert mitgenommen; `release-please.yml` → Release-PR; CI/Conformance |
| **Merge der Release-PR** | Paket-Tags entstehen → `publish.yml` (npm) per Dispatch |
| **`app-v3.*`-Tag** | `build-on-tag` → APK + AAB als CI-Artefakt, Job `ios` → signierte IPA → TestFlight (`deploy/ios/README.md`); ein Tag unter `app-v3` bricht ab |
| **`ota-v3-<n>`-Tag** | `ota-v3.yml` → unsignierte Live-Update-ZIPs; nach dem Signieren nimmt `deploy.yml` die Zeiger |
| **Release published** | `publish.yml` hängt tgz-Assets an (npm-Pakete) |

> **GITHUB_TOKEN-Tags triggern keine Workflows** (GitHub-Rekursionsschutz).
> Deshalb stößt `release-please.yml` `publish.yml` ausdrücklich per
> `workflow_dispatch` an, statt sich auf `on: push tags` /
> `on: release` zu verlassen.

---

## Die npm-Pakete

Konfiguriert in `release-please-config.json` (sechs Pakete: `wot-core`,
`adapter-yjs`, `adapter-automerge`, `wot-relay`, `wot-vault`, `wot-profiles`).

1. Conventional Commits unter `packages/<x>/**` bumpen das jeweilige Paket.
2. Merge der Release-PR → Tag `<component>-vX.Y.Z` (z. B. `core-v0.5.2`).
3. `release-please.yml` (Job `trigger-publish`) dispatcht `publish.yml` pro
   released Paket.
4. `publish.yml` published nach npm via **Trusted Publishing (OIDC)** — kein
   Token im Repo. Der Anspruch nennt `publish.yml`, worauf npmjs.com konfiguriert
   ist (deshalb Dispatch als Top-Level-Workflow, nicht `workflow_call`).

---

## Die App

Alles Weitere zur App steht in `apps/wot-v3/README.md` (Builds, Ziele, Live-Update) und
`deploy/ios/README.md` (iOS). Kurz:

### Version

Die Version kommt **aus dem Tag**: `app-v3.4.1` → `VERSION_NAME` 3.4.1, `versionCode`
nach `major * 10000 + minor * 100 + patch` (`apps/wot-v3/scripts/version-from-tag.sh`,
`apps/wot-v3/android/app/build.gradle`). Keine Datei wird dafür gebumpt.

### Ein App-Release schneiden

1. `main` ist im gewünschten Stand, CI grün.
2. Tag setzen und pushen: `git tag app-v3.x.y && git push origin app-v3.x.y`.
3. `build-on-tag` abwarten (Artefakt `android-app-v3.x.y`; der Job `ios` lädt zu TestFlight).
4. Signieren und ausliefern über den Signierdienst:
   ```bash
   gh workflow run sign-on-dispatch.yml -R real-life-org/wot-release -f app=wot -f tag=app-v3.x.y
   # zusätzlich Play:  -f play=true [-f play_track=alpha]
   ```
   Danach: F-Droid (`fdroid.utopia-lab.org`) und das GitHub-Release `app-v3.x.y` (Obtainium)
   tragen die signierte APK. Details im `wot-release`-README.

### Live-Update (OTA)

Nur für Korrekturen ohne neue native Hülle: Tag `ota-v3-<n>` auf `main` → `ota-v3.yml` →
`gh workflow run sign-on-dispatch.yml -R real-life-org/wot-release -f app=wot -f tag=ota-v3-<n>` →
das Release `ota-v3-<n>` startet `deploy.yml`, der die Zeiger setzt. Ablauf und Prüfungen:
`apps/wot-v3/README.md`, Abschnitt Live-Update.

---

## Ein Paket-Release schneiden

1. **Arbeiten wie immer** mit Conventional Commits (`feat:`, `fix:`, `feat!:`).
   Der Pfad bestimmt die Komponente: `packages/wot-core/**` → core, usw.
2. release-please hält automatisch eine **Release-PR** offen (Titel „chore:
   release …"). Sie zeigt die geplanten Versionen + Changelogs.
3. **Release-PR mergen.** Damit entstehen die Tags und npm wird publiziert.

---

## Rollback

- **OTA (v3):** ein neues `ota-v3-<n>`-Release mit dem früheren Stand; der Deploy nimmt die Zeiger
  des neuesten Releases (`scripts/release/v3-ota-pointers.sh`).
- **Native App:** kein Downgrade möglich (versionCode nur steigend). Fix
  vorwärts: Patch-Release schneiden.
- **npm:** `npm deprecate` / neue Patch-Version. Kein Unpublish.

---

## Warum es so gebaut ist (Kurzfassung)

- **Plattform ist Trigger, nicht Gehirn:** die Build-Logik lebt in
  `apps/wot-v3/scripts/build-android.sh` und `build-ios.sh`, die YAML ist nur Hülle. Ein Umzug zu
  Forgejo/GitLab tauscht die Hülle.
- **Schlüssel-Verwahrung:** nicht rotierbare Signierschlüssel liegen nur auf dem
  Server; CI baut reproduzierbar und unsigniert.
- **Getrennte Züge:** Pakete über release-please, die App über eigene Tags. Die App
  hängt an keinem Paket dieses Repos, also gibt es nichts zu kaskadieren.

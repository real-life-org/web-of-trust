# F-Droid listing

The listing of Web of Trust on F-Droid, in fastlane layout, lives at
`android/app/fastlane/metadata/android/<locale>/` (`title.txt`, `short_description.txt` with 80
characters at most, `full_description.txt`, `images/phoneScreenshots/01.png` to `06.png`). That is
where the official F-Droid repository (f-droid.org) reads it: next to the Gradle module its metadata
builds (`subdir: apps/wot-v3/android/app`). Our own repository `https://fdroid.utopia-lab.org/fdroid/repo`
shows the same files.

The screenshots are the App Store sets: `../appstore/` (German) for `de-DE`, `../appstore-en/` (English)
for `en-US`, copied as `01.png` to `06.png`. Taking new ones: copy them again. There is no feature
graphic.

On our server the files live in `fdroid/metadata/org.reallife.weboftrust/<locale>/`, next to
`fdroid/metadata/org.reallife.weboftrust.yml`. That yml carries no `Name`, `Summary` or `Description`:
if it did, `fdroid update` would write those into index v2 in place of every localized text.

## Changing the listing

1. Edit the files under `android/app/fastlane/metadata/android/` and merge. f-droid.org picks them up with the next version it builds.
2. For our own repository, copy them to the server: `fdroid/metadata/org.reallife.weboftrust/<locale>/` (texts) and `<locale>/images/phoneScreenshots/` (screenshots), below `/home/anton/docker-container/wot-fdroid/`.
3. Publish. Either wait for the next regular signing run (`sign-and-deploy` in wot-release runs `fdroid update` and picks the files up), or rebuild the index now. `fdroid update` needs `config.yml`, which lives only in the secrets folder; the signing script mirrors it next to the repo for the run and removes it afterwards. For a metadata-only update do the same by hand on the server:

```bash
FD=/home/anton/docker-container/wot-fdroid/fdroid
docker run --rm --entrypoint sh \
  -v /home/anton/secrets/wot-fdroid:/secrets:ro -v "$FD":/fdroid:rw \
  ghcr.io/real-life-org/wot-release-signer:latest -c '
    set -e; C=/fdroid/config.yml
    [ -e "$C" ] && { echo "config.yml already there, check it"; exit 1; }
    trap "rm -f $C" EXIT
    (umask 077; sed "s#^keystore:.*#keystore: /secrets/keystore.p12#" /secrets/config.yml > "$C")
    cd /fdroid && fdroid update'
ls "$FD/config.yml" 2>/dev/null && echo "config.yml left behind, remove it"
```

4. Check the live index: `https://fdroid.utopia-lab.org/fdroid/repo/index-v2.json`, package `org.reallife.weboftrust`, `metadata.description` must have both locales.

## The official F-Droid repository (f-droid.org)

f-droid.org builds the app itself from the tagged commit and publishes it only when its build is
byte-identical to the APK we sign: Reproducible Builds with our signature (`Binaries` and
`AllowedAPKSigningKeys` in its metadata). The APK it compares with is the release artifact's
`app-fdroid-release-unsigned.apk` (`scripts/build-android.sh`, step 6), signed by wot-release.

That APK has no live update, on purpose: F-Droid admits code that is downloaded later only behind an
explicit opt-in (Inclusion Policy). Both builds run `scripts/fdroid-prepare.sh` and then
`assembleRelease`, with the version from `android/version.properties`. F-Droid finds a new version
by its tag `app-v<VERSION_NAME>` and reads both lines of that file (`UpdateCheckData`), so a release
bumps the file, and adds `changelogs/<VERSION_CODE>.txt` next to the listing, before it is tagged.

F-Droid's source scanner rejects the prebuilt tools pnpm installs (esbuild, turbo) and the archives of
the Capacitor CLI. The web bundle is built by then, so the recipe deletes them before the scan
(`scandelete`); `node_modules/@capacitor/android` stays, Gradle needs it.

### Checking that F-Droid's build matches ours

`repro/` holds a recipe template and a script that run F-Droid's build the way its pipeline does, in
`registry.gitlab.com/fdroid/fdroidserver:buildserver-trixie`, from the repository mounted at `/src`.
The script takes the commit from `COMMIT` and fills in the version of that commit's
`android/version.properties`, as the recipe in fdroiddata must (F-Droid refuses an APK whose version
differs from its recipe before comparing hashes):

```bash
T=$(mktemp -d); mkdir -p "$T/metadata"
cp repro/org.reallife.weboftrust.yml "$T/metadata/"; cp repro/run.sh "$T/"
docker run --rm -e COMMIT=<commit> -v "$T":/work -v /path/to/web-of-trust:/src:ro \
  registry.gitlab.com/fdroid/fdroidserver:buildserver-trixie /work/run.sh
sha256sum "$T"/org.reallife.weboftrust_*.apk   # compare with our unsigned F-Droid APK of the same commit
```

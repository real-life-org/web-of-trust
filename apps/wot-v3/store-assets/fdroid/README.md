# F-Droid listing

The listing of Web of Trust in the F-Droid repository `https://fdroid.utopia-lab.org/fdroid/repo`, in fastlane layout: `title.txt`, `short_description.txt` (80 characters at most), `full_description.txt` per locale.

On the server the files live in `fdroid/metadata/org.reallife.weboftrust/<locale>/`, next to `fdroid/metadata/org.reallife.weboftrust.yml`. The yml carries no `Name`, `Summary` or `Description`: if it did, `fdroid update` would write those into index v2 in place of every localized text.

The phone screenshots are the App Store sets: `../appstore/` (German) for `de-DE`, `../appstore-en/` (English) for `en-US`, each 01 to 06, copied to `<locale>/images/phoneScreenshots/` on the server. There is no feature graphic.

## Changing the listing

1. Edit the files here and merge.
2. Copy them to the server: `fdroid/metadata/org.reallife.weboftrust/<locale>/` (texts) and `<locale>/images/phoneScreenshots/` (screenshots), below `/home/anton/docker-container/wot-fdroid/`.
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

# F-Droid listing

The listing of Web of Trust in the F-Droid repository `https://fdroid.utopia-lab.org/fdroid/repo`, in fastlane layout: `title.txt`, `short_description.txt` (80 characters at most), `full_description.txt` per locale.

On the server the files live in `fdroid/metadata/org.reallife.weboftrust/<locale>/`, next to `fdroid/metadata/org.reallife.weboftrust.yml`. The yml carries no `Name`, `Summary` or `Description`: if it did, `fdroid update` would write those into index v2 in place of every localized text.

The phone screenshots are the App Store set in `../appstore/` (01 to 06), copied to `<locale>/images/phoneScreenshots/` on the server for both locales. There is no feature graphic.

To change the listing: edit the files here, copy them to the server, run `fdroid update` in the signer container (wot-release).

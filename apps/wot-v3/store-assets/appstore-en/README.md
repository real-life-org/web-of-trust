# App Store screenshots, English

The English counterpart of `../appstore/`: the same six screens, same file names, same size (1206×2622 PNG), language `lang=en`. Copied into the F-Droid `en-US` listing (`../fdroid/README.md`).

From `apps/wot-v3`:

```bash
WOT_APPSTORE_LANG=en WOT_APPSTORE_DIR=store-assets/appstore-en pnpm exec playwright test -c playwright.screenshots.config.ts appstore
```

How they are taken: `../appstore/README.md`. The QR code, the dates and the times differ on every run.

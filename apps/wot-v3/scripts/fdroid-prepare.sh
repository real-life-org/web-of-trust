#!/usr/bin/env bash
# The web part of the APK the official F-Droid repository builds (f-droid.org, metadata
# org.reallife.weboftrust in fdroiddata): dependencies, the fdroid web bundle WITHOUT live update, cap
# sync without the live-update plugin, and the store-build check on the synced assets. Gradle runs
# afterwards: F-Droid runs it itself (gradle: [yes]), our release runs it in scripts/build-android.sh;
# both take the version from android/version.properties. Both call this script, so both build the same APK: F-Droid compares its
# build with the APK we sign (Reproducible Builds, our signature; Binaries in the metadata).
#
# Live update stays off in this APK, on purpose: F-Droid admits code that is downloaded later only
# behind an explicit opt-in (Inclusion Policy). Our own channels (our F-Droid repository, GitHub,
# Play, App Store) keep it.
#
# Needs: VITE_MEDIATOR_DID (the mediator the native builds name; check-build.mjs rejects a build
# without), node and pnpm (packageManager in the root package.json). Run from anywhere.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$APP_DIR/../.." && pwd)"
abort() { echo "ABORT: $*" >&2; exit 1; }
[ -n "${VITE_MEDIATOR_DID:-}" ] || abort "VITE_MEDIATOR_DID is not set"

export VITE_TARGET=fdroid
export VITE_DISABLE_LIVE_UPDATE=true
unset VITE_UPDATE_CHANNEL VITE_UPDATE_SERVER_URL

echo "==> fdroid 1/3 dependencies (frozen lockfile)"
( cd "$ROOT" && pnpm install --frozen-lockfile --filter wot-v3 )

echo "==> fdroid 2/3 web bundle without live update + store-build check"
( cd "$APP_DIR" && pnpm exec vite build --outDir dist-fdroid && node scripts/check-build.mjs dist-fdroid )

echo "==> fdroid 3/3 cap sync android without the live-update plugin + check on the synced assets"
( cd "$APP_DIR" && pnpm exec cap sync android )
( cd "$APP_DIR" && node scripts/check-build.mjs android/app/src/main/assets/public build-meta/module-graph.json )

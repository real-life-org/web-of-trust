#!/usr/bin/env bash
# The floor of the live update (src/platform/capacitor/ota-floor.ts) against the OTA tags in the history
# of HEAD: a native build takes no bundle at or below its floor, so the floor has to reach the newest
# ota-v3-<n> that is an ancestor of the build. Otherwise the fresh build would take that bundle, code
# older than its own. Called by build-android.sh and build-ios.sh before anything is built.
#
# Fails closed: on a shallow clone (the tags of the history cannot be seen), on a floor file that does
# not read as one number, when git cannot list the tags, and on an OTA tag in the history above the floor.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FILE="${OTA_FLOOR_FILE:-$APP_DIR/src/platform/capacitor/ota-floor.ts}"
abort() { echo "ABORT: $*" >&2; exit 1; }

SHALLOW=$(git rev-parse --is-shallow-repository) || abort "git cannot say whether this clone is shallow"
[ "$SHALLOW" = "false" ] || abort "shallow clone: the OTA tags in the history cannot be seen (checkout with fetch-depth 0)"
LINES=$(grep -cE '^export const OTA_FLOOR = ' "$FILE" || true)
[ "$LINES" = "1" ] || abort "$FILE: expected exactly one line 'export const OTA_FLOOR = <n>'"
FLOOR=$(sed -nE 's/^export const OTA_FLOOR = ([0-9]+)$/\1/p' "$FILE")
[ -n "$FLOOR" ] || abort "$FILE: the floor is not a whole number"

# a checked assignment: a failing git is not an empty list of tags
TAGS=$(git tag --merged HEAD --list 'ota-v3-*') || abort "git cannot list the OTA tags in the history of HEAD"
NEWEST=0
while IFS= read -r t; do
  [[ "$t" =~ ^ota-v3-([0-9]+)$ ]] || continue
  n=$((10#${BASH_REMATCH[1]}))
  [ "$n" -le "$NEWEST" ] || NEWEST=$n
done <<< "$TAGS"

[ "$NEWEST" -le "$FLOOR" ] || abort "ota-v3-$NEWEST is in the history of this build, the floor is $FLOOR: raise OTA_FLOOR to $NEWEST before tagging"
echo "    ok: live-update floor $FLOOR, newest OTA tag in the history: ${NEWEST}"

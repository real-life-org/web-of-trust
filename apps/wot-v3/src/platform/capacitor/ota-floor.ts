// The live-update sequence this source stands at or above: every bundle ota-v3-<n> with n at or below
// it was built from this code or from older code, so a shell built from here takes none of them. A
// fresh native build runs its shipped bundle (sequence 0) and would otherwise take the bundle on the
// server, which may be older than itself, and with it code that refuses the stock the newer code wrote.
//
// Raise it after every OTA tag: to <n> once ota-v3-<n> is in the history. scripts/check-ota-floor.sh
// (store builds) fails when an OTA tag in the history of the build is above it. One line, read by that
// script as text.
export const OTA_FLOOR = 2

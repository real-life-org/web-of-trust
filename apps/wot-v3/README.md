# Web of Trust v3

The store app on the Real Life Trust Protocol (`@real-life/trust-protocol`, the version in
`package.json`). Layers, app port, simulation, the real adapter, identity, verify, conversation and
report screens, boundary checks.

What a merge to `main` ships, and what it does not:

- **The web app**: a merge that touches `apps/wot-v3` deploys it to `web-of-trust.de/app/`
  (`.github/workflows/deploy.yml`). A change of the stored state reaches its users with the merge.
- **Native apps, over the air**: only a tag `ota-v3-<n>` and the signing that follows (see "Live update").
- **Native apps, as a release**: only a tag `app-v3.x.y` (`build-on-tag.yml`).

## Run

```bash
pnpm install                       # from the repo root
pnpm --filter wot-v3 dev           # harness target on http://localhost:5273
```

URL parameters of the harness: `scenario` (`iiw`, `iiw-future`, `empty`, the identity scenarios
`fresh-install`, `gen2-upgrade`, `locked`, `bio-invalidated`, `recovery`, `message-states`, and
`encounter` / `conversation` / `blocked`: two phones side by side on the real adapter and the real
library over an in-memory carrier, not met yet, met with a few messages, or with one blocking the
other, `harness/pair.tsx`; with `carrier=mediator` over the VTI mediator with its double in the page,
with `carrier=live` over the TSP 1.0 mediator whose DID is in `mediator`, required, and `insecure=1`
for a local instance on plaintext loopback endpoints), `lang` (`en`, `de`),
`theme` (`light`, `dark`, `system`), `open` (a conversation key such as `c:priya`), `catalog` (an
identity, verify or report screen with a set state, ids in `harness/catalog.ts`,
`harness/catalog-verify.ts` and `harness/catalog-report.ts`). The identity scenarios run the
identity runtime on a fake device; their passphrase is the public test value `harness passphrase`,
their words the public test phrase `abandon … about`.

### Workbench

Published as the simulator at `https://web-of-trust.de/simulator/` (deploy.yml, the harness build with
`VITE_HARNESS_DEFAULT=workbench`: it opens on the workbench when the address names no scenario).
Locally `http://localhost:5273/?scenario=workbench` (architecture §7.4): the real app on the real library,
several phones on one stage. Harness target only. The layout is the Claude Design workbench's
(`trust-protocol/apps/gesamtsimulator`), the devices are the loopback devices of `harness/loopback.ts`,
the page is `harness/workbench/`.

- **Stage**: the trust graph (d3-force), derived from the devices' contact lists and nothing else
  (`harness/workbench/graph.ts`): one edge per pair of people who hold each other, blue for a meeting,
  green when both disclosed their identity, amber dashed one way. **Cameras** over the stage: God's
  eye draws everything, which no device holds; a person's camera draws only what their device holds.
  Clicking a node opens that phone.
- **Phones**: floating windows on the stage, each the full app in its own frame
  (`?scenario=workbench&phone=<id>`, a 300 px phone scaled into a 280 px window, up to 560 px tall so
  the code screen shows the scan button without scrolling), draggable by the
  title bar, with its own online switch, collapsible into the dock. No onboarding: the identities are
  set up through the real port steps with the public test phrases of `harness/loopback.ts`. Where
  they sit is `harness/workbench/berths.ts`, the Claude Design workbench's rules: fixed berths on the
  flanks of the graph (right-top, left-top below the camera overlay, then a step inward on each
  flank), a position given once when a phone opens and changed only by a drag, and a cap on devices
  open at once (the gear, default 2): opening past it closes the phone longest untouched, never the
  focused one, and the newcomer takes its place. The graph's centre leans away from the occupied
  flanks.
- **Ceremony**: the apps' own flow, choreographed on the stage (`harness/workbench/flight.ts`, the
  Claude Design workbench's flight): when a phone opens its camera, the phone whose code it is pointed
  at (the room's newest card that is not its own) flies to the centre of the stage and tilts, the
  scanning phone flies over it with its viewfinder punched out, the code shows through the hole; once
  it has landed the lens opens (`world.ceremony.land()`) and the fake camera sees the code, the app
  asks its question, both fly back. Under `prefers-reduced-motion` the lens opens after a beat and
  nothing flies. God mode's `meet` reads the code directly; the lens is not involved.
- **Wire**: along the bottom, every sealed envelope a phone handed its carrier, newest first, with the
  phone that took it and the disposition, watched on the phones themselves (`harness/workbench/tap.ts`,
  matched by the envelope's nonce), so it is the same over every carrier.
- **Parameters**: `people=jonas,noah,lea,mara,sam` (2 to 5, in that order), `met=jonas-noah,noah-lea`
  (the pairs that met before the page opened; `met=none` for a fresh room), `carrier=mediator | memory
  | live` (default: the VTI mediator double in the page, the apps' own carrier path, offline; over the
  in-memory carrier a shown code cannot tie an incoming confirmation to itself, E9, and the app takes
  the way over the list) with `mediator=<did>` and `insecure=1` as for the two phones, `lang`, `theme`,
  `tz`.
- **Clock**: virtual, running a second per second as a device's would (the library's due work runs on
  it: the sweep that joins a second encounter into the first contact, the stars), jumped by the buttons
  (`+1 min`, `+1 h`, `+1 day`); over a live mediator it follows the wall clock.
- **Known through a star**: a person's camera draws, dotted, the pairs its contacts' stars name
  (`ContactDetail.sharedContacts`, Trust §5): Noah learns that Jonas knows Lea when Lea trusted both.

Not here yet: fault injection on the wire, god mode (meet and trust from the stage), the artifact sheet
of a device, the Outside camera, a sign on the scanning phone when nobody shows a code.

### Unlock measurement on a device

`harness.html?measure=kdf` measures the unlock of the vault (PBKDF2-HMAC-SHA-256 600 000 rounds plus
AES-256-GCM, 10 runs, architecture §5.2) on the device it runs on and copies the result as text.
Measuring on the phone: `pnpm dev --host`, open the address on the phone. WebCrypto needs a secure
context, so over the LAN address use `adb reverse tcp:5273 tcp:5273` and open
`http://localhost:5273/harness.html?measure=kdf` (Android, USB); a plain LAN `http://` address shows
"no WebCrypto here".

### Gesture measurement on a device

`harness.html?measure=gestures` runs the scenario of `tests/rltp/perf.bench.test.ts` in the browser it is
opened in, with the real adapter, the real library and real WebCrypto: phone A meets `peers` people
(default 8) over the connection ceremony and the mediator double, `msgs` messages (default 10) each way per
contact. Then the first `pending` people (default 0) go offline and A writes each of them 3 more messages,
which the mediator takes and nobody delivers. Before anything is measured the page checks the stock of A
and stops with an error if it differs from what the run built: the contact count; per conversation the
messages received and sent; the undelivered ones are exactly the messages written while offline (by their
ids), all in phase `accepted` (not `accepted` with `held`); and the sync of A reads a delivery status for
exactly as many open messages (`sync.pendingOut` of its last attempt). Then every phone is locked (as when
the app is closed); only the contacts the gestures go to that are online stay in the run and are reopened on
their databases, and A is reopened cold twice (a new port on its simulated device and databases: the runtime boots,
the vault opens with the harness passphrase, the holder opens). The second cold open is measured: the first
does what only a first one has to (a stock of an older holder codec is migrated and stored). Then the stock is
checked again on the reopened A (its counts must be the ones before). Then A shows its code, gives trust
and sends a message: the code five times, trust and message each `min(peers, 5)` times (they go to different contacts, the online ones first;
a run marked `(offline)` went to an offline one).

`idb=real` (the default) runs A on the browser's IndexedDB, in databases of its own under a prefix unique
to the run (`wot-measure-<time>-<random>-`); the run never opens, lists or deletes any other database of
the origin. After the run, also after a failure, A is locked and every database under the prefix is
deleted, together with leftovers of measurement runs aborted more than an hour ago. The result says what
the deletion did. `idb=fake` runs A in memory (fake-indexeddb). The other phones are always in memory.

A is the only owner of its databases in a run, so its holder store answers reads from memory, as the app
does under a real Web Lock (`src/adapters/rltp/store-idb.ts`, exclusive). `reads=row` measures the row check
per read instead (the store's default, and the app's without the Locks API). The result names the mode
(`store reads of A: from memory (exclusive)` or `row check per read`).

`holder=rows` measures A on the library's logical rows over the IndexedDB record store (`harness/holder-rows.ts`)
instead of on the one value (`holder=one`, the default; any other value is an error). The stock is built, grown
or restored, and saved, on the one value; then A opens on rows twice, as on the one value: the first opening
copies the one value and is not measured, the second is the measured cold open, and the gestures follow on it. The result names the
holder (`holder of A: …`) and the copy; `reads` is of the one-value store only. The driver takes `--holder rows`.

The result:

- where the stock came from (built in this run, with the setup time, or a snapshot with what built it)
- the cold open of A: until the first published models (`done`), the longest block, until rest, the
  characters A's holder commits wrote (`store.commit.chars`) and the probe's counters and spans, and its
  timeline until rest
- the stock check, A's own messages not delivered before measuring (by delivery phase), the open messages
  the sync reads a status for, and the size of A's state (the bytes of its JSON text in UTF-8, from the
  sealed holder row in A's database: its ciphertext less the 16-byte tag)
- per gesture, online and offline runs apart: median, minimum, maximum and each value of `done` (time to the
  command's result), the longest block of the main thread, and for the code `visible`: until the real
  `QrCode` component rendered the code and two animation frames passed (its removal afterwards not
  included). For the message `visible` too: A's real conversation screen (`ConversationScreen` in the app's
  providers, harness/send-visible.tsx) is open, the text is typed into its composer and the send button
  tapped (the screen's `useDraft`, as in the app); `visible` is from the tap until the new text is in the
  thread and two animation frames passed, with the delivery phase the conversation gave the message then
  (`phase shown at visible`). Each send is a minute of the virtual clock after what came before (own
  messages of the same millisecond have no fixed order in the thread). The first run of each gesture is
  named on its own. Trust has no screen here: it is measured until `done`
- per run what the adapter of A did (probe `src/adapters/rltp/perf.ts`), once until `done` and once until all
  phones came to rest (`done` included; `nothing more` when nothing followed).
  - Counters: `store.read`, `store.read.row` (a read that took the row from IndexedDB; the rest of
    `store.read` was answered from memory), `store.read.opened` (the blob decrypted, not served from the kept plain text),
    `store.parse`, `store.commit`, `store.commit.chars`, `app.readAll` (also reads served from memory;
    `app.get` is not counted), `app.write`, `holder.call` (write-gate calls, `gate.run`, not holder
    methods), `sync`, `sync.attempt` (a sync that read the holder), `sync.pendingOut` (open messages per
    attempt), `sync.holderReads` (the snapshots an attempt read its views from: one `holder.views()`, all
    views, delivery statuses and group provenance from it), `project`, `publish`.
  - Spans (count and total time): `store.read`, `store.commit`, `holder.call`, `act`, `sync`, `sync.views`
    (the snapshot and every view computed from it), `sync.wait` (from a caller asking for a sync until the sync starts:
    the serial queue and the wait for the holder to be quiet; a caller joining a sync already asked for
    has its own), `finish.write` (an act committed in the library waits in the serial queue and writes its
    projections and `done`), `finish.sync` (the result is durable and waits for the sync before it returns;
    not for the code, which starts that sync and returns without waiting for it), `finish.after` (what runs
    after that before the result returns; for the code the announcement at the carrier), `card.compact` (the compact link of the code, computed after the act's result),
    `project`, `publish`, `app.write`.
  - Counters count what started, spans what ended: at `done` the two can differ.
- for the first and the last run of each gesture the timeline until rest, one line per event
  `+<ms from the start of the run> <event> <detail>` (details are kinds and counts, never contents or ids;
  at most 600 events per run): `gesture.start`, `gesture.done`, `gesture.rest`; each holder call through
  the write gate (`call.start`/`call.end`, numbered, labelled with what is called, the end naming the
  holder methods; calls run side by side, the indent is the number of calls open); `act`; every store read
  (whether it opened the blob) and commit (the characters written), each naming the holder call whose step
  the library's queue runs (the queue runs one step at a time, in the order the methods were called);
  `holder.events` (a commit's events by kind); the sync (`sync.ask` with who asked and whether it joined
  one already asked for, `sync.queued.end`, `sync.quiet` while it waits for the holder calls to end,
  `sync.wait.end`, `sync.views`, `sync.take`); `finish.write`, `finish.sync`, `finish.after`; the
  transport (`transport.out` a document handed to the carrier, `transport.report` its answer,
  `transport.in` an envelope or a ceremony document coming in); every app-db write with the kinds it
  writes (`intents:running`, `log:message`, `kv:clock`, …); for the message `ui.message.shown` (the text is
  in the thread), `ui.message.visible` (two frames later, with the phase shown then) and `ui.message.phase` (each phase shown, until
  rest). Below the timelines of the message, each store
  commit with its holder call, its start and duration, and whether it started before or after `done`.

Limits:

- Spans are no split of the total time. They overlap and run side by side: a sync contains its view reads,
  its projection and its publish; a holder call contains the store reads it awaits and the time it waits;
  several holder calls run at once, so their totals can exceed the time of the gesture.
- All phones and the mediator double run in the same JavaScript context: their work lengthens the measured
  time but is not in A's counters.
- The five runs are not repeats under the same conditions: each changes the stock, and trust and message
  go to different contacts.
- `visible` is the isolated QR component, not the verify screen (no navigation, no verify flow, no store
  subscriptions, no switch to the compact code), and two frames are no proof that the code was painted
  or can be scanned.
- The longest gap of the ticker hints at a blocked main thread; it does not prove a single long task, nor
  whether the screen could be used.
- The message's screen is the conversation alone (no shell, no navigation, no conversation list); its
  phases on the timeline are read from the model at each update of the screen.
- The cold open is that of the port: its vault is the fake one (1000 PBKDF2 rounds, not the app's 600 000;
  the unlock is measured on its own, `measure=kdf`), and no screen of the app is rendered.
- Not measured: the app's screen for trust, a real mediator over a real network, the app's shell at a cold
  start.

#### Large stocks: snapshots and the driver

Building a stock costs more per contact the larger it gets (every commit of A writes its whole state), so a
stock of hundreds of contacts is built once and kept as a snapshot (`harness/stock-snapshot.ts`): NDJSON, one
line per part, never one string in the page. It holds a header (format version, app commit and library
version of the served build, holder codec, `peers`/`msgs`/`pending`, the counts of the stock check, the bytes
of A's state, the sessions that built it with their times), the virtual clock, the contacts and the open
messages, the mediator double's keys and held frames, and per device kept (A and the contacts the gestures go
to that are online; the others are only contacts in A's stock and are not kept) its simulated device (vault,
keystore, prefs), its seed and how far its deterministic entropy ran, and every row of its databases as
IndexedDB holds it, with the row count of each store (sealed rows stay ciphertext: the keys are in the vault,
under the harness passphrase). Large binary values go in blob lines of their own.

A snapshot enters a run in one way only, for `load` and `grow` alike. The reader checks every line and the
lines against each other: the header against the library and itself (format version; holder codec not newer;
counts within bounds; the stock check's counts the ones its counts give; sessions from 0 to `peers`), the
contacts and open messages against the header, the mediator's keys, the devices (exactly A and the kept
contacts, in order; their seeds; entropy positions whole numbers within a bound; a vault naming the identity
whose two databases follow), each store with exactly its declared rows, each blob complete (its parts in
order, each of the size its length gives) and used by exactly one row, no section missing, twice or out of
order, no unknown line, and the end line's count. Every identifier stands once: a line is exactly the text
the writer writes (so no key is named twice in an object), a Map or Set names each key once, no two devices
share an identity, and rows are restored with `add`, never `put`: a key a store already holds (as IndexedDB
compares keys: 0 and -0 alike, binary keys by their bytes) is refused with store and key, and a row with an
in-line key must hold the key it was exported under. After each database the rows standing in each store are
counted in the database and must be the declared number. A store's key generator (autoIncrement) is not
carried: its next key after a restore follows the highest key restored. Then the size of A's restored state is compared with the
header's, A is opened cold and the stock check runs on it against the header's counts. The counts and the
state size in the result are the ones found on the restored A. Any difference ends the run with a message
naming both sides; nothing in a snapshot drives a loop beyond a bound checked first.

- `save=1`: after the build (or the growth) and the stock check (all phones locked) the page offers the
  snapshot to the driver (`window.__wotStockOut`) and waits until it was read, then measures.
- `stock=<name>`: no build; the page waits for the driver to hand over a snapshot (`window.__wotStockIn`),
  restores it as above, and measures. A snapshot of an older holder codec is fine (the library migrates it
  when A opens, the result says so).
- `grow=<n>` with `stock=<name>`: after the same restore and check, A meets more phones until it has `n`
  contacts; the grown stock goes the way of a build (its snapshot's header names the grown counts and every
  session).
- `only=stock`: no gestures; the stock is built, grown or restored, saved when asked, checked and A opened cold.

The driver `scripts/measure-gestures.mjs` runs one headless Chromium page against a running server of the
harness target and prints a progress line (the page's status and the tab's heap) every 30 s:

```sh
VITE_TARGET=harness npx vite --port 5391 --strictPort &
WOT_CHROME_PATH=<chromium> node scripts/measure-gestures.mjs build --url http://localhost:5391 \
  --peers 100 --msgs 5 --pending 5 --snapshot <dir>/stock-100.ndjson --result <dir>/result-100-direct.txt
WOT_CHROME_PATH=<chromium> node scripts/measure-gestures.mjs load --url http://localhost:5391 \
  --snapshot <dir>/stock-100.ndjson --result <dir>/result-100-a.txt
```

`build` writes the snapshot and then the result of measuring on the stock it built; `load` measures on a
snapshot. `grow` builds a stock in several sessions: the page restores a snapshot, A meets more phones until
it has `--peers` contacts, the grown stock is written to `--out` and measured. The offline contacts and their
open messages stay the snapshot's: in a grown stock they are among the oldest contacts and were written to
before the later meetings, which the counts of the stock check do not see. Each session is saved, so a crash
loses one session, not the stock:

```sh
node scripts/measure-gestures.mjs grow --url http://localhost:5391 --snapshot <dir>/stock-100.ndjson \
  --peers 200 --out <dir>/stock-200.ndjson --result <dir>/result-200.txt
```

`--only-stock` builds, grows or loads without measuring the gestures. Keep snapshots outside the repository
(a stock of 100 contacts is tens of MB). A snapshot is written to a file of the driver's process next to its
place and renamed into it once complete, so an existing snapshot stays as it was when a run fails; the result
file always describes the run, its result or why it failed. The app commit (`+changes` when the checkout
differs from it) and the library version come from the served build (`harness-build.json`, written with the
harness bundle, or by the dev server from the checkout it serves), not from the driver's checkout. Limits of a
long build:

- Do not edit the checkout while a run on the dev server lasts: its hot reload restarts the page and the
  stock is lost (the driver ends the run when the page reloads). For a run of hours, serve a build instead:
  `pnpm build:harness`, then `VITE_TARGET=harness npx vite preview --outDir dist-harness --port <port>`.
- Every phone of the build lives in the one tab until the build ends; the driver raises the tab's heap limit
  to 8 GB (`WOT_HEAP_MB`), the mediator double keeps no logs during a build, and the progress lines show the
  heap. A tab that crashes ends the run with that reason.
- A run holds a Web Lock named by its prefix while it lives: the sweep of stale measurement databases of
  another run never deletes those of a build still running, however old.
- The phones get 20 000 rounds to come to rest after each meeting or gesture before the run ends as one that
  does not rest.
- Headless Chromium has no screen wake lock (the request fails quietly) and keeps the page visible; the
  driver turns off Chromium's throttling of background timers.

On a phone as for the unlock measurement: `pnpm dev`, `adb reverse tcp:5273 tcp:5273`, open
`http://localhost:5273/harness.html?measure=gestures`. Keep the phone unlocked and the tab in front: the page holds a screen wake lock while it runs, and a run during which the page was hidden (a browser throttles a hidden page) ends as failed instead of showing numbers.

### Scenario player

`http://localhost:5273/harness.html` (architecture §7.3; `?scenario=<id>` preselects one, default
`iiw-duo`). Harness target only; `scripts/check-build.mjs` rejects a store build that ships it.

- **Phones**: one to three side by side, each an iframe with its own app instance, fake device,
  identity runtime and simulated holder (`harness.html?phone=<n>`). Scenarios with `phones`
  (`iiw-duo`: Jonas, Priya, Marcus) give each phone its own scenario; any other scenario runs as
  independent devices. Data scenarios run unlocked (`passphrase+biometric`), so every fault switch
  has a runtime to act on.
- **Shared sim transport** (`harness/player/transport.ts`): a timeline `send` step echoes on the
  sender and is delivered to the receiver's world; while the transport is gone, deliveries queue in
  order and arrive when it is back.
- **Timeline**: the scenario's `timeline` as a step list with play, pause, single step and reset;
  `at` is the virtual-time offset to the previous step (`+10s`, `+5m`, `+1h`, `+1d`).
- **Clock**: −1 h (device clock set back: connectivity `clock: behind` until time passes the
  high-water mark again), +1 min, +1 h, +1 day, jump to a local scenario time.
- **Faults**: transport gone (connectivity `carrier: unreachable`, queued count), vault write fails
  (every seed vault write transaction aborts), biometrics unavailable, host close fails (S5 throws).
- **View**: number of phones, language, theme (live, no reload), screen catalog on phone 1.
- **Inspector**: per phone identity status, open holders, connectivity, faults, contact count and the
  fake device's operation names; no words, passphrases or keys. Transport state and the player log.

The model (`harness/player/player.ts`, `phone.ts`, `transport.ts`, `timeline.ts`) has no React and is
tested in `tests/harness-player.test.ts`; the panels (`harness/player/ui/`) are pure components on
`src/ui/primitives`; `e2e/player.spec.ts` drives the page (`WOT_PLAYER_SHOTS=<dir>` writes screenshots).

## Layers

| Folder | Role | May import |
|---|---|---|
| `src/port/` | app port: read models, commands, events, errors, store helpers | only `src/port/` |
| `src/adapters/rltp/` | the real adapter; the only place that imports `@real-life/trust-protocol` (pinned 0.9.0): holder store and app-db in IndexedDB sealed under the DEK, write gate, serial sync (ingest, fence, projection), command service with the intent journal, transport (the VTI mediator with the TSP 1.0 wire, `wire.ts` the only importer of `@openvtc/*` and `@noble/*`; in-memory carrier for loopback; unconfigured without a mediator) | port, `platform/ports.ts`, the library |
| `src/adapters/identity/` | identity runtime under the port, shared by both adapters: boot matrix, setup, restore, unlock, protection, delete, Gen-2 reset; words → root IKM | port, `platform/ports.ts`, `@scure/bip39` |
| `src/adapters/sim/` | simulation: in-memory world in port terms, simulated holder host | port, `platform/ports.ts`, `adapters/identity` |
| `src/platform/` | `ports.ts` (interfaces), `seed-vault/` (vault format §5.2, IndexedDB and memory backends), `capacitor/`, `web/`, `fake/` | `ports.ts`; Capacitor only in `capacitor/` |
| `src/flows/` | pure state machines with their transition tables: onboarding, recovery, unlock, protection, delete, Gen-2 reset, boot route, verify | port and `platform/ports.ts`, type-only |
| `src/hooks/` | React bridge over port stores (`useSyncExternalStore`); `flow-runner.ts` executes flow effects against port and platform | port, flows, `app/nav`, i18n |
| `src/ui/primitives/` | Radix + cva primitives on the WoT tokens, labels as props | Radix, cva, clsx, tailwind-merge |
| `src/ui/components/` | presentational components | primitives, i18n, port types |
| `src/screens/` | thin composition of hooks and components | hooks, ui, i18n, port types |
| `src/app/` | composition root, shell, navigation machine | everything except the library |
| `harness/` | scenarios, the screen catalogs, loopback devices (`loopback.ts`: real adapter on fake-indexeddb and a fake device), the mediator double (`mediator-double.ts`), harness boot, scenario player (build target `harness` only) | everything except the library; nothing in `src/` imports it except the dynamic import of `harness/boot` in `app/compose.ts` |

The rules are enforced by `.dependency-cruiser.cjs` (CI gate) and `eslint.config.js` (editor
feedback). `tests/boundaries/fixtures/` holds one file per forbidden pattern; each must be rejected.

## Checks

| Script | What |
|---|---|
| `pnpm lint` | ESLint incl. import bans and no literal strings in screens and components |
| `pnpm typecheck` | app, tests, configs |
| `pnpm check:boundaries` | dependency-cruiser on `src` and `harness` |
| `pnpm check:boundaries:negative` | every negative fixture must be reported |
| `pnpm test` | Vitest: port contract on the simulation, port rules and the encounter on the real adapter (loopback over fake-indexeddb, `tests/rltp/`), the wire and the mediator carrier over the double, the transport injection matrices (`tests/crash/transport-*`), flow transitions incl. verify, hooks, nav, Secret, port purity, i18n, build check; `RLTP_LIVE_MEDIATOR=1` with `MEDIATOR_DID` (a TSP 1.0 mediator, 0.45 or later; `MEDIATOR_ALLOW_INSECURE=1` for a local one) adds the live run |
| `pnpm build:web` | web build plus store-build check (`scripts/check-build.mjs`): no simulation in the module graph, no source maps, no scenario data, no live-update code. Published at https://web-of-trust.de/app/ by `deploy.yml` (`VITE_BASE_PATH=/app/`, the mediator of the store builds) with every merge that touches `apps/wot-v3` |
| `pnpm build:fdroid`, `build:play`, `build:appstore` | the web bundle of a native target plus the same check; each sets its live-update (OTA) channel: `v3-android` for `fdroid` and `play`, `v3-ios` for `appstore`. `VITE_DISABLE_LIVE_UPDATE=true` leaves live update out; only `scripts/fdroid-prepare.sh` sets it, for the APK the official F-Droid repository builds |
| `pnpm e2e` | Playwright against the built harness: scaffold screens, every identity and verify screen light and dark, the two-phones encounter on the real library, the workbench (three phones, cameras, wire, dock), the two phones over the VTI mediator double (encounter with delivery hints, a message each way, a block; `e2e/live-mediator.spec.ts` against a TSP 1.0 mediator with `RLTP_LIVE_MEDIATOR=1` and `MEDIATOR_DID`, `MEDIATOR_ALLOW_INSECURE=1` for a local one), the scenario player (not in CI; `WOT_CHROME_PATH` for a local Chromium, `WOT_E2E_DIAG=<file>` logs failed requests). No retries. On the development host of 18.10. the sandboxed Chromium aborts requests under parallel load with `net::ERR_INSUFFICIENT_RESOURCES` or `net::ERR_NETWORK_CHANGED`, reproduced with a static page and no app code; run there with `--workers=1` |

## Build targets

`VITE_TARGET` is required: `fdroid`, `play`, `appstore`, `web`, `harness`. A missing or unknown
target aborts the build. Store targets run the real adapter; `VITE_MEDIATOR_DID` names the VTI
mediator a build carries through (one per build, `src/adapters/rltp/TRANSPORT.md` "The VTI mediator");
the web build may run without it (documents wait in the holder's custody before the trias), the
native store builds (fdroid, play, appstore) are refused by the store-build check without it. CI and
the release build take it from the repository variable `VITE_MEDIATOR_DID`; it is never written to
the repo. It must name a TSP 1.0 instance (mediator 0.45 or later): the wire speaks TSP 1.0 only and
does not work with a Rev 3 mediator such as 0.44, and its DID must stay within about 328 characters,
or no card fits its hint; the store-build check refuses a longer one (`src/adapters/rltp/TRANSPORT.md`,
Limits). The card-link dictionary (`src/adapters/rltp/card-link-dictionary.ts`, version 2) is made for
mediator.web-of-trust.de: with that mediator a card with a name of 12 characters and one hint fits the
verification QR in version 15; a longer name, more hints or another mediator need a larger QR, and the
bounds `MAX_CARD_BYTES` and `MAX_PAYLOAD` hold regardless. Platform ports (`src/platform/ports.ts`): web scanner `html5-qrcode`
(only in `platform/web`), native scanner, share sheet, mail composer, local notifications, app
state, back button, deep links and live update over the Capacitor plugins of `apps/demo` plus
`@capacitor/share`, `@capacitor/filesystem`, `@capacitor/local-notifications` and
`capacitor-email-composer` (only in `platform/capacitor`). Their native side is checked on the device.

## Live update

Every native build we publish (Play, App Store, the APK) takes signed web bundles over the air
(`@capawesome/capacitor-live-update`, `src/platform/capacitor/live-update.ts`). The web build does not,
and neither does the APK the official F-Droid repository builds from source
(`scripts/fdroid-prepare.sh` sets `VITE_DISABLE_LIVE_UPDATE=true`); it is updated through F-Droid only.

- **Channels**: `v3-android` (Play AAB and APK, the web bundle of `VITE_TARGET=play`) and `v3-ios`
  (`VITE_TARGET=appstore`). The Gen-2 channels (`ios`, `android`, `android-foss`, `android-box`) are
  never read by a v3 shell.
- **Signed only**: the app carries the public key `ota/live-update-public.pem`. Each manifest holds a
  signed envelope (app, channel, bundle id, sequence, the zip's SHA-256 checksum, `minNative`); the app
  verifies it before it downloads anything and takes a bundle only for its own app and channel. The
  plugin then refuses a zip whose checksum differs from the envelope's. The plugin gets no `publicKey`
  on purpose: with one it checks only a zip signature and skips the checksum, so any other validly
  signed zip would pass. The private key stays with the signing service wot-release.
- **Never back**: the sequence `<n>` of `ota-v3-<n>` only goes up; a shell takes no bundle at or below
  the one it runs, and none at or below the floor its build was made with
  (`src/platform/capacitor/ota-floor.ts`). A fresh native build runs its shipped bundle, and the bundle
  on the server may be older than it. After every OTA tag `ota-v3-<n>` the floor is raised to `<n>`;
  a store build fails when an OTA tag in its history is above the floor
  (`scripts/check-ota-floor.sh`).
- **Fits the shell**: the envelope names `minNative`, the newest `app-v3.*` tag in the history of the
  bundle's commit. A shell older than that keeps its bundle. A change to the native side (a plugin, a
  permission, Swift or Kotlin) needs a store release before an OTA tag that relies on it.
- **Applied at the next start**, never under a running session; a bundle that does not reach
  `LiveUpdate.ready()` within 10 s is rolled back to the shipped one.
- **What may go over the air**: fixes and small changes. A new feature goes through the stores (App
  Store Review Guideline 3.3.2; the same line for Play).
- **Publishing**: tag `ota-v3-<n>` on main → `ota-v3.yml` builds the zips (`scripts/build-ota.sh`) →
  start the signing (`gh workflow run sign-on-dispatch.yml -R real-life-org/wot-release -f app=wot -f
  tag=ota-v3-<n>`) → wot-release signs and publishes the release `ota-v3-<n>` → that release starts the
  Pages deploy, which verifies every manifest against the bundle and the public key
  (`scripts/release/v3-ota-pointers.sh`) and serves it at `web-of-trust.de/updates/<channel>/latest.json`.
- **Off switch**: `VITE_DISABLE_LIVE_UPDATE=true` at build time; or delete the release, after which the
  next deploy serves the previous `ota-v3` release's pointers.

## Android shell

`android/` and `capacitor.config.ts` are the v3 app's own native shell, taken from `apps/demo` without
the F-Droid flavor. Application id `org.reallife.weboftrust` (the Gen-2 app's), in the debug build
`org.reallife.weboftrust.debug` named "Web of Trust v3 (debug)", so a test APK installs next to the
Gen-2 app. Version from `android/version.properties` (3.0.0 → versionCode 30000, formula of
`apps/demo`), bumped before every release tag (`scripts/build-android.sh` checks that both agree). `capacitor.config.ts` needs `VITE_TARGET`: every target
lists `@capawesome/capacitor-live-update` in `includePlugins`, with a `readyTimeout`, unless
`VITE_DISABLE_LIVE_UPDATE=true` is set.

Own plugins (Java, `android/app/src/main/java/org/reallife/weboftrust/`): `BiometricKeystore` (from
Gen 2, one Keystore key and entry per identity namespace `wot_v3_<ns>`, prompt texts from the app,
`KEY_INVALIDATED` and `KEY_NOT_FOUND` reported; without alias the Gen-2 entry; minSdk 26: biometric
unlock from Android 8 with strong biometrics (class 3, a cancel button), from Android 11 (API 30) also
with the screen lock, `BiometricPolicy.java`; unlock and store need the alias, the Gen-2 entry is only
found and removed), `ScreenProtection`
(FLAG_SECURE on sensitive screens, no app-switcher picture while covered), `AppSettings` (the app's
settings page, the per-app language on Android 13+). Card links `https://web-of-trust.de/c` open the
app; they are verified App Links only once the landing serves `assetlinks.json`.

Login at services (experimental): `https://web-of-trust.de/a#client_id=…&request_uri=…` (an App Link, a
Universal Link, the landing's `/a` page without the app), also read by the verify page's scanner and its
manual entry, opens a page that lets the library open the link (`holder.login.open`: the service's
did:webvh log and its signed request are fetched and verified), names the service by the verified host,
says that the identifier toward the service does not come back from the recovery words alone, and decides
the request: log in, decline, or leave it open (`src/lib/login-link.ts`, `src/flows/login.ts`,
`src/adapters/rltp/login.ts`, `src/port/login.ts`). The identifier per service is a did:vh log the library
writes and keeps; the app builds no token and sends nothing by itself. The profile tab lists the services
the device holds an identifier for.
A same-device request returns to the browser through the platform's `BrowserPort`. Prototype and its
reviews: port-experimente `src/lab/anmeldung/`. In the harness, `window.__wotDevice.openLink(url)` opens
the app with a link.

Biometric storage (`BiometricStore.java`): entry files (`android.util.AtomicFile`, no-backup files),
their Keystore keys and the Gen-2 entry behind one lock for the process; the plugin only calls
`has`, `checkUnlock`, `unlock`, `store` and `remove`. Its contract:
- After a failure or a process abort, either the old or the new confirmed entry stays decryptable.
- When the state is unclear, no key that may still be needed is removed.
- Reading never changes anything.

An entry file that cannot be parsed (API 26–29: an abort during the first store of a namespace can
leave an empty or half file) counts as no entry: `store` writes over it without removing a key,
`remove` deletes it. Keys that no entry names can stay after an abort or a removal the Keystore
refused; they belong to no ciphertext, so no secret is affected. `remove` of a namespace collects
them once the disk confirms that no entry of it is left; nothing else collects them.

Integration tests (`./gradlew testDebugUnitTest`, Robolectric on API 28 and 35 with the real
`AtomicFile`, file system and `SharedPreferences`; an in-memory Keystore that throws
`KeyPermanentlyInvalidatedException` and `UserNotAuthenticatedException` like the real one, fails
on exists/create/encrypt, and can refuse deletes silently): failed write, process abort between
`startWrite` and `finishWrite`, a read during a write that provably waits at the lock (issue #444),
restart, invalidated and missing keys, Keystore failures, an unreadable entry file, reading changes
nothing, remove and its collection of unnamed keys, the Gen-2 entry (its key goes only after the
preferences are written).

Limits of the shell:
- The biometric key is time-bound (10 s after an authentication, as in Gen 2), not bound to the
  prompt with a `CryptoObject`: it is usable for 10 s after any device authentication, also after
  unlocking the phone; from Android 11 the screen lock counts like biometrics; a newly enrolled
  fingerprint does not invalidate it (only removing the screen lock does).
- Below Android 13 the app-switcher cover is FLAG_SECURE set on pause; some devices take the picture
  before that. Sensitive screens are protected by FLAG_SECURE while shown.
- No app data in a backup or a device-to-device transfer (`res/xml/data_extraction_rules.xml`,
  `backup_rules.xml`): each device writes its own state; a new device restores from the magic words.

| Command | What it does |
|---|---|
| `VITE_MEDIATOR_DID=did:… JAVA_HOME=<JDK 21> scripts/build-debug-apk.sh` | play bundle, store-build check on the bundle and on the synced assets, `cap sync android`, `testDebugUnitTest` (JUnit of `BiometricPolicy`), `assembleDebug`, native artifact check (`check-native-artifact.sh ota`: the live-update plugin is in the dex and in the Capacitor configuration); prints the APK path |
| `scripts/build-android.sh app-v3.x.y` | release build from a tag (`build-on-tag.yml` on `app-v3.*`): unsigned Play AAB and APK (both with the live-update plugin, channel `v3-android`; `check-native-artifact.sh ota`) and the APK for the official F-Droid repository (without it; `no-ota`), `build-info.json`, `SHA256SUMS` in `out/release/` in the format of the Gen-2 build, signed and uploaded by the signing service |
| `scripts/check-native-artifact.sh <apk/aab/ipa/.app> no-ota/ota` | the OTA check on a native artifact (architecture §8.2 step 3): `ota` for every build we publish (Android and iOS) and for the debug APK, `no-ota` for the APK of the official F-Droid repository |

The CI job `android` in `wot-v3.yml` builds the debug APK as the artifact `wot-v3-debug-apk` (skipped
with a notice when `VITE_MEDIATOR_DID` is empty).

## iOS shell

`ios/` is the Capacitor iOS project (Swift Package Manager, `CapApp-SPM/Package.swift` regenerated by
`cap sync ios`), bundle id `org.reallife.weboftrust`, iOS 15+, the same `capacitor.config.ts` with
`VITE_TARGET=appstore`. `@capacitor/keyboard` with `resize: 'native'` shrinks the web view to the space
above the keyboard (without it iOS pushes the whole page up and the header leaves the screen; the
resize follows the keyboard animation with a short delay). The release path (tag → signed IPA → TestFlight, what Tillmann does once, what
runs per release) is `deploy/ios/README.md`; the App Store Connect checklist is in `rltp`.

Own plugins (Swift, `ios/App/App/`, registered in `MyViewController.swift`): `BiometricKeystore` (one
keychain item per identity namespace `wot_v3_<ns>`, `SecAccessControl .userPresence` with
`WhenUnlockedThisDeviceOnly`, store writes or updates in place so the old item stays readable after a
failure; the Gen-2 item of `apps/demo` only found and removed; `KEY_INVALIDATED` never occurs on iOS,
a new face or finger keeps the item), `ScreenProtection` (a cover over the window from
`willResignActive` to `didBecomeActive` while an identity is open or a sensitive screen shows, also the
words of the onboarding; it looks like the web cover: app background, network symbol in the tinted
circle, app name, one line in the app language from `setCoverText`; iOS has no public way to forbid a
screenshot; the event `screenshotTaken` from `userDidTakeScreenshotNotification`), `AppSettings` (the app's page in Settings; iOS has one page, so
`language` opens the same page, with a Language row because the app ships `en` and `de`). Permission
texts in `en.lproj`/`de.lproj/InfoPlist.strings`. Card links are Universal Links (`App.entitlements`
`applinks:web-of-trust.de`, `apps/landing/public/.well-known/apple-app-site-association`).

| Command | What it does |
|---|---|
| `scripts/version-from-tag.sh app-v3.x.y` | `VERSION_NAME` and `BUILD_NUMBER` from the tag, the Android formula |
| `scripts/build-ios.sh app-v3.x.y` (macOS) | release build from a tag (`build-on-tag.yml` job `ios`): appstore bundle, `cap sync ios`, store-build check, plugin completeness, archive, signed IPA with the workflow secrets or unsigned archive without them, native artifact check, `build-info.json`, `SHA256SUMS` in `out/release-ios/` |
| `scripts/build-ota.sh ota-v3-<n>` | live-update bundles from an OTA tag (`ota-v3.yml`): one zip per channel, `build-info.json` with `minNative`, `SHA256SUMS` in `out/ota/`, unsigned |
| `scripts/upload-testflight.sh app-v3.x.y` (macOS) | fastlane `pilot` upload with the App Store Connect API key, into the external group `IOS_TESTFLIGHT_GROUP` |

The Swift compiles only in the `ios` job (no Mac here); `tests/ios-shell.test.ts` checks the project
against the TypeScript side (plugin names and methods, every plugin in the Swift package, version from
the tag, the workflow's secrets against `deploy/ios/README.md`).

## Not here yet

- `fastlane/` (store metadata), `fdroid/`: they move from `apps/demo` in the cutover PR, when v3 takes
  over the `apps/demo` path (architecture §8.3).
- The rest of the real adapter (`src/adapters/rltp/TODO.md` lists what the library still lacks):
  replying, blocking anonymous group members, trust, groups. The player still lacks
  counterpart scripts, checkpoints, the desktop frame and "scan" between two phones.
- Taken over from `apps/demo`: scanner, live update, back button, clipboard, the seed vault (out of
  wot-core) and the Gen-2 names. Still to come: the error filter.

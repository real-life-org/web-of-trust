// Loopback devices (architecture §3.3): the real adapter on the real library, each device with its
// own fake platform (vault, keystore, prefs), its own in-memory IndexedDB (fake-indexeddb, so every
// page load starts clean; the gesture measurement hands one device a prefixed scope of the browser's own,
// harness/measure-scope.ts) and one endpoint on a shared in-memory carrier. Identities are set up
// through the real port steps with public test phrases; states come only from real holder acts.

import { IDBFactory } from 'fake-indexeddb'
import { createRltpPort, mediatorTransport, memoryCarrier, type MediatorCarrier, type MemoryCarrier, type PerfProbe, type RltpFaults, type RltpPort } from '../src/adapters/rltp'
import type { WireConfig } from '../src/adapters/rltp/wire'
import type { HolderOpener } from '../src/adapters/rltp/session'
import type { DeviceTimers } from '../src/adapters/rltp/transport'
import type { ContactId, IdentityNs, Mnemonic, Secret } from '../src/port'
import { secret } from '../src/port'
import { createFakePlatform, fakeDevice, fakeEntropy, fakeIdentityPlatform, type FakeDevice, type VirtualClock } from '../src/platform/fake'
import type { EntropyPort, Language } from '../src/platform/ports'
import { webDatabases } from '../src/platform/web/identity'

/** Public BIP-39 test phrases (vectors), one per loopback person. Never real secrets. */
export const LOOPBACK_PHRASES = [
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  'legal winner thank year wave sausage worth useful legal winner thank yellow',
  'letter advice cage absurd amount doctor acoustic avoid letter advice cage above',
  'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong',
  'jelly better achieve collect unaware mountain thought cargo oxygen act hood bridge',
] as const

export const LOOPBACK_PASSPHRASE = 'harness passphrase'

export interface LoopbackDevice {
  readonly id: string
  /** the namespace of its identity: the names of the databases its adapter writes derive from it */
  readonly ns: IdentityNs
  readonly port: RltpPort
  readonly platform: ReturnType<typeof createFakePlatform>
  readonly device: FakeDevice
  readonly faults: RltpFaults
  /** the IndexedDB factory the device writes to */
  readonly idb: IDBFactory
  /** the seed of its deterministic entropy */
  readonly seed: number
  /** how far its deterministic entropy has run (bytes taken): a device reopened on its databases
   *  continues there, so it never repeats a value it already handed out */
  entropyUsed(): EntropyUsed
}

/** the bytes taken from a device's two deterministic entropy sources */
export interface EntropyUsed {
  readonly identity: number
  readonly platform: number
}

/** the most bytes a device's entropy is taken to have run: far beyond any stock (a few KB per contact),
 *  and a skip of it still ends within seconds */
export const ENTROPY_MAX = 1 << 28

/** why `x` is no position of a device's entropy (a whole number of bytes from 0 to ENTROPY_MAX), or null */
export function entropyPositionProblem(x: unknown): string | null {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= ENTROPY_MAX ? null : `${JSON.stringify(x) ?? String(x)} is no entropy position (a whole number from 0 to ${ENTROPY_MAX})`
}

/** fakeEntropy(seed) that counts the bytes it hands out and starts after `skip` of them (uuid() takes
 *  16), so a device reopened later continues the sequence where it stood */
export function countedEntropy(seed: number, skip = 0): EntropyPort & { used(): number } {
  const problem = entropyPositionProblem(skip)
  if (problem) throw new Error(`entropy of seed ${seed}: ${problem}`)
  const inner = fakeEntropy(seed)
  // the sequence is byte by byte: skipping n bytes is taking them
  for (let left = skip; left > 0; left -= 65536) inner.bytes(Math.min(left, 65536))
  let used = skip
  return {
    bytes(n) {
      used += n
      return inner.bytes(n)
    },
    uuid() {
      used += 16
      return inner.uuid()
    },
    used: () => used,
  }
}

export { memoryCarrier, type MemoryCarrier }

/** how much device time the harness drives a refusal that persists before it waits for the next move
 *  of the clock (a button, a written message) */
export const DRIVE_LIMIT_MS = 60_000

/** The carrier's timers on the phones' virtual clock, driven by the harness (#430): when the carrier
 *  plans a redelivery, the harness moves the clock to its due time after a zero-delay yield of the event
 *  loop (turns, not time), so nothing waits real time and the phones see the time that passed. A
 *  refusal that persists (rate limit, a failing store) is driven for at most `limit` of device time in
 *  a row; the next move of the clock by anyone else starts a new stretch, and the timer stays planned.
 *  The budget is the carrier's, not an endpoint's: the harness has one carrier and two phones, and a
 *  stretch moves both phones' clocks (their own timers fire as in real device time). */
export function drivenTimers(clock: VirtualClock, limit = DRIVE_LIMIT_MS): DeviceTimers {
  let driven = 0
  let last: number | null = null
  return {
    now: () => clock.now(),
    setTimer(at, fn) {
      let live = true
      const cancel = clock.setTimer(at, () => {
        live = false
        fn()
      })
      setTimeout(() => {
        if (!live) return
        if (last !== clock.now()) driven = 0
        const step = Math.max(0, at - clock.now())
        if (driven + step > limit) return
        driven += step
        clock.advance(step)
        last = clock.now()
      }, 0)
      return () => {
        live = false
        cancel()
      }
    },
  }
}

export async function loopbackDevice(opts: {
  /** the in-memory carrier, or the VTI mediator C (the real wire) over the mediator double's network
   *  (`net`, harness/mediator-double.ts) or the real one */
  carrier: MemoryCarrier | { readonly mediator: { readonly did: string; readonly net?: WireConfig['net'] }; readonly timers?: DeviceTimers }
  id: string
  name: string
  words: string
  clock: VirtualClock
  seed: number
  language?: Language
  /** tests: the carrier as the adapter sees it (a lease that records what the session hands it) */
  /** the ceremony a shown code starts (RltpPortDeps.ceremony); 'card' when absent: the harness's
   *  phones show the card of encounter-scan unless they run the app's ceremony */
  ceremony?: 'shared-connect' | 'card'
  /** tests: the app's foreground and background, as the session sees it */
  lifecycle?: { onState(cb: (s: 'active' | 'background') => void): () => void; current?(): 'active' | 'background' }
  wrap?: (t: ReturnType<MemoryCarrier['endpoint']> | MediatorCarrier) => ReturnType<MemoryCarrier['endpoint']> | MediatorCarrier
  /** the IndexedDB the device writes to; a fresh in-memory one (fake-indexeddb) when absent */
  idb?: IDBFactory
  /** the measuring probe handed to the adapter (RltpDeps.perf) */
  perf?: PerfProbe
  /** the device's writer reports a real exclusive lock, so its holder store answers reads from memory
   *  (store-idb.ts). Only for a device that alone opens its databases (its own IndexedDB, or a scope of
   *  names no one else opens: the gesture measurement); default false, a row check per read */
  exclusive?: boolean
  /** the session opens its holder with this instead of on the one value (holder-rows.ts) */
  holderOpener?: HolderOpener
  /** reopen an identity set up before instead of setting one up: its simulated device (vault, prefs,
   *  keystore) and how far its entropy ran; `idb` must hold its databases. The runtime boots, the vault
   *  opens with the harness passphrase and the holder opens, as the app does at a cold start */
  existing?: { readonly device: FakeDevice; readonly entropyUsed: EntropyUsed }
}): Promise<LoopbackDevice> {
  const device = opts.existing?.device ?? fakeDevice()
  const entropy = countedEntropy(opts.seed, opts.existing?.entropyUsed.identity ?? 0)
  const platformEntropy = countedEntropy(opts.seed + 1, opts.existing?.entropyUsed.platform ?? 0)
  const platform = { ...createFakePlatform({ clock: opts.clock, device, seed: opts.seed + 1, ...(opts.language ? { language: opts.language } : {}) }), entropy: platformEntropy }
  const entropyUsed = (): EntropyUsed => ({ identity: entropy.used(), platform: platformEntropy.used() })
  // the wipe deletes and verifies the databases the adapter really writes (review 420 R8-3)
  const idb = opts.idb ?? new IDBFactory()
  const identity = fakeIdentityPlatform(device, { clock: opts.clock, entropy, databases: webDatabases(idb) })
  const faults: RltpFaults = { killAt: null }
  const carrier = opts.carrier
  const made: ReturnType<MemoryCarrier['endpoint']> | MediatorCarrier =
    'mediator' in carrier
      ? mediatorTransport({ did: carrier.mediator.did, clock: carrier.timers ?? opts.clock, network: platform.network, ...(carrier.mediator.net ? { net: carrier.mediator.net } : {}) })
      : carrier.endpoint(opts.id)
  const transport = opts.wrap ? opts.wrap(made) : made
  const port = createRltpPort({
    faults,
    ceremony: opts.ceremony ?? 'card',
    ...(opts.lifecycle ? { lifecycle: opts.lifecycle } : {}),
    ...(opts.perf ? { perf: opts.perf } : {}),
    ...(opts.holderOpener ? { holderOpener: opts.holderOpener } : {}),
    identity,
    idb,
    transport,
    // two phones in one page: each device has its own writer
    writer: { acquire: async () => ({ release: () => undefined, exclusive: opts.exclusive === true }) },
  })
  const rt = port.runtime
  try {
    await rt.boot()
    if (opts.existing) {
      // the cold start: the identity the vault names as active, unlocked with the harness passphrase
      const u = await rt.unlock.passphrase(secret(LOOPBACK_PASSPHRASE))
      if (!u.ok) throw new Error(`loopback: reopening ${opts.id}: the vault did not open (${JSON.stringify(u.error)})`)
      const o = await rt.unlock.open()
      if (!o.ok) throw new Error(`loopback: reopening ${opts.id}: the holder did not open (${JSON.stringify(o.error)})`)
      const ns = device.vault.stores.meta.get('active')
      if (typeof ns !== 'string') throw new Error(`loopback: reopening ${opts.id}: no active identity`)
      return { id: opts.id, ns: ns as IdentityNs, port, platform, device, faults, idb, seed: opts.seed, entropyUsed }
    }
    const r = await rt.setup.reserve('setup', 'passphrase')
    if (!r.ok) throw new Error('loopback: reserve')
    const ns: IdentityNs = r.value.ns
    const w = await rt.setup.writeVault(ns, {
      mnemonic: secret(opts.words.split(' ')) as unknown as Secret<Mnemonic>,
      protection: { mode: 'passphrase', passphrase: secret(LOOPBACK_PASSPHRASE) },
      profile: { name: opts.name },
      termsVersion: rt.termsConsent().current,
    })
    if (!w.ok) throw new Error('loopback: vault')
    const i = await rt.setup.initHolder(ns)
    if (!i.ok) throw new Error('loopback: init')
    const a = await rt.setup.activate(ns)
    if (!a.ok) throw new Error('loopback: activate')
    return { id: opts.id, ns, port, platform, device, faults, idb, seed: opts.seed, entropyUsed }
  } catch (e) {
    // no device comes out, so no one else can close what its port has open: its databases would stay held
    await rt.lock('user').catch(() => undefined)
    throw e
  }
}

/** Two phones meet in the connection ceremony (shared-connect; the phones were made with
 *  `ceremony: 'shared-connect'`): B shows the code, A reads it with its camera and proposes, B accepts
 *  the proposal. Returns each phone's id of the other, once both ceremonies are complete. */
export async function meetOverCeremony(A: LoopbackDevice, B: LoopbackDevice, settle: () => Promise<void>): Promise<{ bAtA: ContactId; aAtB: ContactId }> {
  const shown = await B.port.trust.showCard().done
  if (!shown.ok) throw new Error('harness: show')
  await settle()
  const proposed = await A.port.trust.confirmCard(shown.value.qr, 'camera').done
  if (!proposed.ok || proposed.value.kind !== 'proposed') throw new Error('harness: propose')
  const connection = proposed.value.connection
  await settle()
  const decisions = B.port.stores.decisions.get()
  const open = decisions.status === 'ready' ? decisions.value.find((d) => d.kind === 'connect-confirm') : undefined
  if (!open) throw new Error('harness: no proposal at the shower')
  const accepted = await B.port.trust.decide(open.id, 'accept').done
  if (!accepted.ok) throw new Error('harness: accept')
  await settle()
  // this meeting's ceremony, by its id (both sides name it alike), not the device's first complete one: a
  // phone that met others before holds several
  const contactOf = (d: LoopbackDevice): ContactId => {
    const c = d.port.stores.connections.get()
    const id = c.status === 'ready' ? c.value.find((x) => x.id === connection && x.status === 'complete')?.contactId : null
    if (!id) throw new Error(`harness: the ceremony did not complete at ${d.id}`)
    return id
  }
  return { bAtA: contactOf(A), aAtB: contactOf(B) }
}

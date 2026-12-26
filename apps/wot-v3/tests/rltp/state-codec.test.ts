// @vitest-environment node
// A stored holder state the library refuses (fail-closed). lib 0.9.0 refuses a state lib 0.8 wrote,
// whose types lack the `/spec/` segment, as `codec-type-uri`. The real path: the state is committed
// into the opening's own (sealed) holder store, the library's load decodes it and throws. The opening
// ends in a typed refusal that names the cause (an earlier version, a newer version, an unknown
// format, a damaged state), never a throw that reads as "open in another tab"; the namespace stays free.
// fixtures/state-v3-lib-0.8.json: trust-protocol lib/test/fixtures/state-v3-lib-0.8.json (the open
// fixture as lib 0.8.0 wrote it), copied unchanged from trust-protocol origin/main c1a2d28 (last
// changed in 517e963).
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { memoryCarrier } from '../../src/adapters/rltp/transport'
import { virtualClock } from '../../src/platform/fake'
import { loopbackDevice, LOOPBACK_PHRASES } from '../../harness/loopback'
import { secret } from '../../src/port'

const lib08 = JSON.parse(readFileSync(new URL('./fixtures/state-v3-lib-0.8.json', import.meta.url), 'utf8')) as Record<string, unknown>

const fault = vi.hoisted(() => ({ state: undefined as unknown, own: undefined as unknown, downgrade: false, seenCodec: undefined as unknown, found: [] as unknown[] }))
vi.mock('@real-life/trust-protocol', async (importOriginal) => {
  type Store = { read(): Promise<{ version: string | null; state: unknown }>; commit(v: string | null, s: unknown): Promise<{ ok: boolean }> }
  const lib = await importOriginal<{ createHolder: (o: { store: Store }, ...rest: unknown[]) => Promise<unknown> }>()
  return {
    ...lib,
    createHolder: async (o: { store: Store }, ...rest: unknown[]) => {
      if (fault.downgrade) {
        // the device's own state as lib 0.14.0 (the 3.1 builds) wrote it: codec 5, which differs from
        // the codec of today (17) in its version, the shared-connect slice (codec 6, lib 0.16.0), the
        // logins slice (codec 7, lib 0.28.0) and the own devices' stock (codec 13, lib 0.50.0); codec 8
        // (lib 0.42.0) adds a member an encounter record may carry, codec 11 a contact's petname and
        // codec 12 the optional recognition register, and this state holds none of them; codec 15 adds
        // the openings and codec 16 (lib 0.52.0) the phase of recognition, with the empty register on a
        // fresh holder; codec 17 (lib 0.53.0) keeps the views of the star in `trustViews`, none on a
        // fresh holder
        const snap = await o.store.read()
        const own = { ...(snap.state as Record<string, unknown>) }
        delete own.sharedConnect
        delete own.logins
        delete own.own
        delete own.openings
        delete own.recognition
        delete own.trustViews
        fault.seenCodec = (snap.state as Record<string, unknown>).codec
        if (!(await o.store.commit(snap.version, { ...own, codec: 5 })).ok) throw new Error('fixture commit')
      } else if (fault.state !== undefined) {
        // the stored state of an earlier (or other) writer, in the opening's own store
        const snap = await o.store.read()
        fault.own ??= snap.state
        // what each opening found in the store, before the fixture replaced it
        fault.found.push(snap.state)
        if (!(await o.store.commit(snap.version, fault.state)).ok) throw new Error('fixture commit')
      }
      return lib.createHolder(o, ...rest)
    },
  }
})

const CASES: readonly [string, unknown, string][] = [
  ['a state lib 0.8 wrote (codec-type-uri)', lib08, 'earlier'],
  ['a state of a newer codec (codec-newer)', { ...lib08, codec: 99 }, 'newer'],
  ['a codec that is no codec (codec-unknown)', { ...lib08, codec: -1 }, 'unknown'],
  ['a state of the wrong shape (shape)', { codec: 3 }, 'damaged'],
  ['a state that is no JSON (not-json)', '{', 'damaged'],
]

it.each(CASES)('%s: the opening answers state-unreadable with its cause, and an opening over a good state works', async (_, state, cause) => {
  const clock = virtualClock(Date.parse('2026-10-26T10:00:00Z'), 'UTC')
  const A = await loopbackDevice({ carrier: memoryCarrier(), clock, id: 'A', name: 'A', words: LOOPBACK_PHRASES[0], seed: 26090 })
  try {
    await A.port.runtime.lock('user')
    expect((await A.port.runtime.unlock.passphrase(secret('harness passphrase'))).ok).toBe(true)
    fault.state = state
    expect(await A.port.runtime.unlock.open()).toEqual({ ok: false, error: { kind: 'state-unreadable', cause } })
    expect(A.port.runtime.state.get().status).not.toBe('other-writer')
    // the namespace is free: an opening over the device's own state goes through
    fault.state = fault.own
    expect((await A.port.runtime.unlock.open()).ok).toBe(true)
    // the refused opening left the stored state as it found it: nothing was deleted, nothing written over
    // it. For `newer` this is the app bundle that falls back behind a stock a later one migrated (a live
    // update rolled back): it shows the stock as unreadable and keeps it for the bundle that reads it
    expect(fault.found.at(-1)).toEqual(state)
    expect(A.port.runtime.state.get()).toMatchObject({ status: 'unlocked' })
  } finally {
    fault.state = undefined
    fault.own = undefined
    fault.found = []
    await A.port.runtime.lock('user')
  }
})

it('a codec-5 state (lib 0.14.0, the 3.1 builds) opens under the library of today: migrations 5 → 6 → … → 17', async () => {
  const clock = virtualClock(Date.parse('2026-10-26T10:00:00Z'), 'UTC')
  const A = await loopbackDevice({ carrier: memoryCarrier(), clock, id: 'A', name: 'A', words: LOOPBACK_PHRASES[0], seed: 26091 })
  try {
    await A.port.runtime.lock('user')
    expect((await A.port.runtime.unlock.passphrase(secret('harness passphrase'))).ok).toBe(true)
    fault.downgrade = true
    expect((await A.port.runtime.unlock.open()).ok).toBe(true)
    // the library itself writes codec 17 (lib 0.53.0); the state it found was set back to 5 and opened
    expect(fault.seenCodec).toBe(17)
    expect(A.port.runtime.state.get()).toMatchObject({ status: 'unlocked' })
    // and the opening works on: a card can be shown
    expect((await A.port.trust.showCard().done).ok).toBe(true)
  } finally {
    fault.downgrade = false
    fault.seenCodec = undefined
    await A.port.runtime.lock('user')
  }
})

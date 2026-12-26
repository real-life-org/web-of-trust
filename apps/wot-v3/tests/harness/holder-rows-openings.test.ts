// The cold open the gesture measurement reports is the same opening on either holder: A opens as often before it,
// and what only a first opening does (a migration of a stock of an older holder codec) is done and stored by then.
// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import { createHolder, decodeState, type HolderState } from '@real-life/trust-protocol'
import { resultText, run, type Options } from '../../harness/gesture-measure'
import type * as Loopback from '../../harness/loopback'
import { HOLDER_CODEC } from '../../src/adapters/rltp'
import type { HolderOpener, HolderOpening } from '../../src/adapters/rltp/session'
import { idbHolderStore } from '../../src/adapters/rltp/store-idb'

const OLDER = 15
const seen = vi.hoisted(() => ({
  /** the openings of A on its closed databases, each with the codec its one value was stored at before it */
  openings: [] as (number | null)[],
  /** opens the one value of A, once its first opening showed how */
  one: null as (() => { read(): Promise<{ version: string | null; state: unknown }>; commit(v: string | null, s: never): Promise<{ ok: boolean }>; close(): void }) | null,
  /** the envelope of every outbox entry a holder wrote, by entry: codec 17 drops the one of a delivered star */
  envelopes: new Map<string, unknown>(),
}))

vi.mock('@real-life/trust-protocol', async (original) => {
  type Store = { commit(v: unknown, state: unknown): Promise<unknown> }
  const real = await original<{ createHolder: (ports: { store: Store }, ...rest: unknown[]) => Promise<unknown> }>()
  return {
    ...real,
    createHolder: (ports: { store: Store }, ...rest: unknown[]) => {
      const store = ports.store
      const commit = (v: unknown, state: unknown) => {
        for (const [d, o] of Object.entries((state as { outbox?: Record<string, { envelope?: unknown }> } | null)?.outbox ?? {})) if (o.envelope !== undefined) seen.envelopes.set(d, o.envelope)
        return store.commit(v, state)
      }
      return real.createHolder({ ...ports, store: { ...store, commit } }, ...rest)
    },
  }
})

/** the state as a library of codec 15 stored it */
const older = (now: unknown): HolderState => {
  type Side = { snapshotDigest: string | null; inflight: Record<string, { viewDigest: string }> }
  type Now = {
    recognition: { phase: string; register?: unknown; anchors?: unknown }
    effects: Record<string, { ack: Record<string, unknown> | null }>
    trustViews: Record<'star' | 'groupStar', Record<string, unknown[]>>
    relationships: Record<string, { tuples: { starOut: Side; groupStarOut: Side }[] }>
    outbox: Record<string, { envelope?: unknown }>
  }
  const { recognition, effects, trustViews, relationships, outbox, ...rest } = now as Now
  // codec 17 keeps a view once, under its digest; before it every sender side held the view beside the digest
  const side = (kind: 'star' | 'groupStar', o: Side) => ({
    ...o,
    snapshot: o.snapshotDigest === null ? null : trustViews[kind][o.snapshotDigest],
    inflight: Object.fromEntries(Object.entries(o.inflight).map(([salt, f]) => [salt, { ...f, view: trustViews[kind][f.viewDigest] }])),
  })
  const out = {
    ...rest,
    codec: OLDER,
    relationships: Object.fromEntries(
      Object.entries(relationships).map(([id, r]) => [id, { ...r, tuples: r.tuples.map((t) => ({ ...t, starOut: side('star', t.starOut), groupStarOut: side('groupStar', t.groupStarOut) })) }]),
    ),
    // and every entry of the outbox had its envelope, a delivered star too
    outbox: Object.fromEntries(Object.entries(outbox).map(([d, o]) => [d, o.envelope !== undefined ? o : { ...o, envelope: seen.envelopes.get(d) }])),
    ...(recognition.phase === 'active' ? { recognition: { register: recognition.register, anchors: recognition.anchors } } : {}),
    effects: Object.fromEntries(
      Object.entries(effects).map(([d, e]) => {
        if (e.ack === null) return [d, e]
        // codec 16 added `due`, and `via`: without it an ack names no line, as an older one
        expect(e.ack.due ?? []).toEqual([])
        return [d, { ...e, ack: Object.fromEntries(Object.entries(e.ack).filter(([k]) => k !== 'due' && k !== 'via')) }]
      }),
    ),
  } as unknown as HolderState
  // it is one the library migrates
  expect((decodeState(out) as unknown as { codec: number }).codec).toBe(HOLDER_CODEC)
  return out
}

vi.mock('../../harness/loopback', async (original) => {
  const real = await original<typeof Loopback>()
  return {
    ...real,
    loopbackDevice: async (opts: Parameters<typeof real.loopbackDevice>[0]) => {
      if (opts.id !== 'A' || !opts.existing) return real.loopbackDevice(opts)
      if (seen.one !== null) {
        const store = seen.one()
        seen.openings.push(((await store.read()).state as { codec: number }).codec)
        store.close()
        return real.loopbackDevice(opts)
      }
      seen.openings.push(null)
      // the first opening finds the stock of an older codec; then it is whatever the measurement asks for
      const asked = opts.holderOpener
      const holderOpener: HolderOpener = {
        databaseNames: (ns) => asked?.databaseNames(ns) ?? [],
        namespaceOf: (name) => asked?.namespaceOf(name) ?? null,
        async open(at: HolderOpening, ports, o) {
          const one = () => idbHolderStore({ idb: at.idb, name: at.oneValueName, sealer: at.sealer, uuid: at.uuid, seal: { sealed: false } })
          seen.one = one
          const store = one()
          const { version, state } = await store.read()
          expect((await store.commit(version, older(state))).ok).toBe(true)
          seen.openings[0] = ((await store.read()).state as { codec: number }).codec
          if (!asked) return { holder: await createHolder({ store, ...ports }, o), store }
          store.close()
          return asked.open(at, ports, o)
        },
      }
      return real.loopbackDevice({ ...opts, holderOpener })
    },
  }
})

beforeEach(() => void Object.assign(seen, { openings: [], one: null }))
beforeEach(() => seen.envelopes.clear())

it('on either holder A opens once before the measured opening, which finds a stock of an older codec migrated', async () => {
  const o: Options = { peers: 1, msgs: 1, pending: 0, realIdb: false, memoryReads: true, only: true }
  const before: Record<string, readonly (number | null)[]> = {}
  for (const holder of ['one', 'rows'] as const) {
    Object.assign(seen, { openings: [], one: null })
    const outcome = await run({ ...o, holder }, null, null, () => undefined, () => undefined, { take: () => Promise.reject(new Error('no snapshot')), give: () => Promise.reject(new Error('no snapshot')) })
    before[holder] = [...seen.openings]
    // the last opening is the measured one: nothing opens after it
    expect(outcome.open.atRest.timeline.map((e) => e.name)).not.toContain('rows.convert')
    expect(resultText({ outcome, cleanup: [] }, { ...o, userAgent: 'x', cores: 1, at: 'now', build: '' })).toContain('measured: the second opening of A')
  }
  expect(before.one).toHaveLength(2)
  expect(before.rows).toHaveLength(2)
  expect(before.one).toEqual([OLDER, HOLDER_CODEC])
}, 60_000)

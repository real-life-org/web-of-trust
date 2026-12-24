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
}))

/** the state as a library of codec 15 stored it */
const older = (now: unknown): HolderState => {
  const { recognition, effects, ...rest } = now as { recognition: { phase: string; register?: unknown; anchors?: unknown }; effects: Record<string, { ack: Record<string, unknown> | null }> }
  const out = {
    ...rest,
    codec: OLDER,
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

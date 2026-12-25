// @vitest-environment node
// The rule of the rounds (session.ts) for the holder's tick and resume, over random sequences of failures and
// recoveries: (a) a call that failed is not run again inside its own pause, (b) one outside its pause is run in the
// next round, whether or not the other fails, (c) there is one round timer at most, and it comes at the end of the
// next pause at the latest, (d) no pause is longer than a minute.
import { expect, it, vi } from 'vitest'
import { pair } from './pair'
import type { ClockPort } from '../../src/platform/ports'
import type * as HostModule from '../../src/adapters/rltp/host'

type Call = 'tick' | 'resume'
const world = vi.hoisted(() => ({
  opened: 0, hosts: 0,
  now: (): number => 0,
  fails: { tick: false, resume: false },
  /** the next due time a call names, after its `when`; null: the holder's own answer */
  due: { tick: null as number | null, resume: null as number | null },
  log: [] as { at: number; call: 'tick' | 'resume'; ok: boolean }[],
  /** the live round timers of A */
  rounds: new Set<{ at: number }>(),
}))
type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>
vi.mock('@real-life/trust-protocol', async (importOriginal) => {
  const lib = await importOriginal<{ createHolder: (...args: unknown[]) => Promise<Methods & { readonly closed: boolean }> }>()
  return {
    ...lib,
    createHolder: async (...args: unknown[]) => {
      const h = await lib.createHolder(...args)
      const mine = ++world.opened
      const over = (call: Call) => async (when: number) => {
        // A is the holder opened last
        if (mine !== world.opened) return h[call]!(when)
        const ok = !world.fails[call]
        world.log.push({ at: world.now(), call, ok })
        if (!ok) throw Error(`${call}: injected`)
        const r = await h[call]!(when) as object
        const after = world.due[call]
        return after === null ? r : { ...r, nextDueAt: when + after }
      }
      return { ...h, tick: over('tick'), resume: over('resume'), get closed() { return h.closed } }
    },
  }
})
vi.mock('../../src/adapters/rltp/host', async (importOriginal) => {
  const lib = await importOriginal<typeof HostModule>()
  return { ...lib, rltpHolderHost: (deps: Parameters<typeof lib.rltpHolderHost>[0]) => {
    // the second host of a pair is B
    if (++world.hosts === 2) return lib.rltpHolderHost(deps)
    const c: ClockPort = deps.clock
    return lib.rltpHolderHost({ ...deps, clock: { ...c, setTimer(at, cb) {
      if (!/\bschedule\b/.test(new Error().stack ?? '')) return c.setTimer(at, cb)
      const t = { at }
      world.rounds.add(t)
      const cancel = c.setTimer(at, () => { world.rounds.delete(t); cb() })
      return () => { world.rounds.delete(t); cancel() }
    } } })
  } }
})

const CALLS = ['tick', 'resume'] as const
it.each(Array.from({ length: 16 }, (_, i) => i + 1))('random failures and recoveries of tick and resume (seed %i): the four rules hold at every step', async (seed) => {
  let x = seed * 2654435761 >>> 0
  const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32 }
  Object.assign(world, { hosts: 0, fails: { tick: false, resume: false }, due: { tick: null, resume: null } })
  world.rounds.clear()
  const p = await pair()
  world.now = () => p.clock.now()
  try {
    await p.reopen(true)
    world.log = []
    /** each call that failed last: its failures in a row, and the end of its pause */
    const failed = new Map<Call, { n: number; until: number }>()
    let failures = 0
    const check = (what: string) => {
      for (const { at, call, ok } of world.log.splice(0)) {
        const f = failed.get(call)
        if (f) expect(at, `(a) ${call} inside its pause, ${what}`).toBeGreaterThanOrEqual(f.until)
        if (ok) failed.delete(call)
        else {
          failed.set(call, { n: (f?.n ?? 0) + 1, until: at + Math.min(60_000, 1000 * 2 ** (f?.n ?? 0)) })
          failures++
        }
      }
      const now = p.clock.now()
      for (const [call, f] of failed) expect(f.until, `(b) ${call} was due and not run, ${what}`).toBeGreaterThan(now)
      expect(world.rounds.size, `(c) round timers, ${what}`).toBeLessThanOrEqual(1)
      if (failed.size > 0) expect([...world.rounds][0]?.at ?? Infinity, `(c) the round at the end of the next pause, ${what}`).toBeLessThanOrEqual(Math.min(...[...failed.values()].map((f) => f.until)))
    }
    const step = async (ms: number, what: string) => { p.clock.advance(ms); await p.settle(); check(what) }
    const often = 0.3 + rnd() * 0.5
    for (let i = 0; i < 90; i++) {
      for (const call of CALLS) {
        if (rnd() < 0.15) world.fails[call] = rnd() < often
        if (rnd() < 0.15) world.due[call] = rnd() < 0.5 ? null : Math.ceil(rnd() * 8000)
      }
      const what = rnd()
      if (what < 0.12) {
        p.carrier.setOnline('A', false)
        await p.settle()
        p.carrier.setOnline('A', true)
        await p.settle()
        check(`the network, step ${i}`)
      } else if (what < 0.24) {
        await p.A().intent('showCard', '', `show|${i}`, {}).done
        await p.settle()
        check(`a commit, step ${i}`)
      } else if (what < 0.3) {
        // what failed is tried now, once however many come at once
        failed.clear()
        const n = 1 + Math.floor(rnd() * 3)
        for (let k = 0; k < n; k++) p.foreground()
        await p.settle()
        check(`the foreground, step ${i}`)
      }
      await step(Math.ceil(rnd() * 5000), `time, step ${i}`)
    }
    expect(failures).toBeGreaterThan(2)
    // the causes are gone: within one longest pause both work, by the clock alone
    world.fails = { tick: false, resume: false }
    for (let i = 0; i < 60; i++) await step(1000, `calm, second ${i + 1}`)
    expect([...failed.keys()], '(d) left over after a minute').toEqual([])
  } finally { await p.close() }
}, 60_000)

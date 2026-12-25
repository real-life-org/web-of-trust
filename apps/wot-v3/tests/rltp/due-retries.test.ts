// @vitest-environment node
// The holder's tick and resume while one of them fails for good: it is run only at the end of its own pauses,
// whatever else brings rounds (an open record past its limit, a journal write that fails every second, the network,
// commits). The calls themselves are counted.
import { expect, it, vi } from 'vitest'
import { DAY, pair } from './pair'
import type { AppWrite } from '../../src/adapters/rltp/app-db'
import type * as AppDbModule from '../../src/adapters/rltp/app-db'
import type { IntentRecord } from '../../src/adapters/rltp/journal'

const fault = vi.hoisted(() => ({
  /** the holder's methods that fail, of the holder opened last */
  holder: new Set<string>(),
  /** A's app store refuses the write that starts a send (its record stays open), and the one that ends it at its limit */
  running: false, expire: false,
  /** the holder's calls, those of them that failed, and the refused writes of an expiry */
  calls: [] as string[], opened: 0, tried: [] as string[],
  /** a call of the holder that waits before it fails */
  hold: null as Promise<void> | null,
}))
type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>
vi.mock('@real-life/trust-protocol', async (importOriginal) => {
  const lib = await importOriginal<{ createHolder: (...args: unknown[]) => Promise<Methods & { readonly closed: boolean }> }>()
  return {
    ...lib,
    createHolder: async (...args: unknown[]) => {
      const h = await lib.createHolder(...args)
      const mine = ++fault.opened
      const over = (name: string) => (...a: unknown[]) => {
        if (mine !== fault.opened) return h[name]!(...a)
        fault.calls.push(name)
        if (!fault.holder.has(name)) return h[name]!(...a)
        fault.tried.push(name)
        return (fault.hold ?? Promise.resolve()).then(() => Promise.reject(Error(`${name}: injected`)))
      }
      return { ...h, tick: over('tick'), resume: over('resume'), get closed() { return h.closed } }
    },
  }
})
vi.mock('../../src/adapters/rltp/app-db', async (importOriginal) => {
  const lib = await importOriginal<typeof AppDbModule>()
  return { ...lib, idbAppDb: (opts: Parameters<typeof lib.idbAppDb>[0]) => {
    const db = lib.idbAppDb(opts)
    return { ...db, async write(writes: readonly AppWrite[]) {
      const r = writes.find((w) => w.store === 'intents')?.value as IntentRecord | undefined
      if (opts.name.endsWith('-A') && r?.command === 'send') {
        if (fault.running && r.state === 'running') throw Error('running: injected')
        if (fault.expire && r.state === 'expired') {
          fault.tried.push('expire')
          throw Error('expiry: injected')
        }
      }
      return db.write(writes)
    } }
  } }
})

type Pair = Awaited<ReturnType<typeof pair>>
const calm = () => {
  fault.holder.clear()
  Object.assign(fault, { running: false, expire: false, hold: null, tried: [] })
}
/** a pair in which A wrote a message whose act never started: its journal record stays open */
async function withOpenRecord(): Promise<Pair> {
  const p = await pair()
  await p.scan()
  await p.settle()
  const bId = p.B().models()!.contacts[0]!.id
  await p.B().intent('counterVerify', bId, 'counter', { contactId: bId }).done
  await p.settle()
  const aId = p.A().models()!.contacts[0]!.id
  // A is the holder opened last (`fault.holder`)
  await p.reopen(true)
  fault.running = true
  await p.A().intent('send', `c:${aId}`, 'send|open', { contactId: aId, text: 'open', draftKey: 'open' }).done
  await p.settle()
  // its own replays are over
  for (const ms of [2000, 10_000, 60_000]) {
    p.clock.advance(ms)
    await p.settle()
  }
  return p
}
/** when the holder calls named ran in `steps` steps of the clock, by the number of the step */
async function when(p: Pair, steps: number, ms: number, call: string): Promise<number[]> {
  const out: number[] = []
  for (let i = 1; i <= steps; i++) {
    fault.calls = []
    p.clock.advance(ms)
    await p.settle()
    for (const c of fault.calls) if (c === call) out.push(i)
  }
  return out
}

it.each(['in a running opening', 'after an opening'] as const)('a resume that fails while an open record is past its limit comes back after its pause, not at once (%s)', async (how) => {
  const p = await withOpenRecord()
  try {
    fault.holder.add('resume')
    // the record passes its limit; the round there is the first whose resume fails, or the opening's is
    if (how === 'after an opening') await p.shutdownA()
    p.clock.advance(90 * DAY)
    if (how === 'after an opening') await p.reopen(true)
    await p.settle()
    // no round at all, which the tick would run in
    expect(await when(p, 60, 1, 'tick')).toEqual([])
    expect(await when(p, 16, 1000, 'resume')).toEqual([1, 3, 7, 15])
    // the record was left as it is, and expires once a resume completes
    expect((await p.intents()).filter((r) => r.command === 'send').map((r) => r.state)).toEqual(['journaled'])
    fault.holder.clear()
    p.clock.advance(60_000)
    await p.settle()
    expect((await p.intents()).filter((r) => r.command === 'send').map((r) => r.state)).toEqual(['expired'])
  } finally { calm(); await p.close() }
})

/** the pauses one after the other, up to the cap: when a call that fails for good runs in two minutes */
const PAUSED = [1, 3, 7, 15, 31, 63]
const show = (p: Pair) => p.A().intent('showCard', '', `show|${Math.random()}`, {}).done
it.each(['tick', 'resume'] as const)('a journal write fails every second, and the %s for good: the rounds of the one do not run the other in its pause', async (call) => {
  const p = await withOpenRecord()
  try {
    fault.expire = true
    p.clock.advance(90 * DAY)
    await p.settle()
    fault.holder.add(call)
    p.foreground()
    await p.settle()
    const ran = { tick: [] as number[], resume: [] as number[] }
    let refused = 0
    for (let s = 1; s <= 120; s++) {
      fault.calls = []
      fault.tried = []
      p.clock.advance(1000)
      await p.settle()
      // the records are settled by a completed resume only; while it fails, the pass after a gesture asks for the round
      if (call === 'resume') await show(p)
      await p.settle()
      for (const c of fault.calls) if (c === 'tick' || c === 'resume') ran[c].push(s)
      if (fault.tried.includes('expire')) refused++
    }
    expect(refused).toBe(120)
    expect(ran[call]).toEqual(PAUSED)
    // the other call ran in every one of those rounds
    expect(ran[call === 'tick' ? 'resume' : 'tick'].length).toBeGreaterThanOrEqual(119)
  } finally { calm(); await p.close() }
})

// ── the failing operation itself, counted: whatever happens inside its pause, it is not tried again ──
const network = async (p: Pair) => {
  p.carrier.setOnline('A', false)
  await p.settle()
  p.carrier.setOnline('A', true)
  await p.settle()
}
/** all that brings a round, a pass or an offer without the clock: the network twice, and a commit of the holder */
const nudge = async (p: Pair) => {
  await network(p)
  await network(p)
  await show(p)
  await p.settle()
}
/** one attempt so far; none by anything inside a pause; one more at the end of each */
async function oncePerPause(p: Pair, tried: () => number): Promise<void> {
  expect(tried()).toBe(1)
  let n = 1
  for (const pause of [1000, 2000, 4000, 8000, 16_000]) {
    await nudge(p)
    expect(tried(), `inside the pause of ${pause} ms`).toBe(n)
    p.clock.advance(pause - 1)
    await p.settle()
    await nudge(p)
    expect(tried(), `just before the end of the pause of ${pause} ms`).toBe(n)
    p.clock.advance(1)
    await p.settle()
    expect(tried(), `at the end of the pause of ${pause} ms`).toBe(++n)
  }
  // a person coming back to the app is told apart: tried now, once
  p.foreground()
  await p.settle()
  expect(tried(), 'on a return to the foreground').toBe(n + 1)
  await nudge(p)
  expect(tried(), 'after it').toBe(n + 1)
}
const count = (what: string) => () => fault.tried.filter((x) => x === what).length

it.each(['tick', 'resume'] as const)('%s: tried once, then once at the end of each pause, whatever happens between', async (what) => {
  const p = await withOpenRecord()
  try {
    fault.running = false
    fault.holder.add(what)
    fault.tried = []
    await p.reopen(true)
    await oncePerPause(p, count(what))
  } finally { calm(); await p.close() }
})

it.each(['tick', 'resume'] as const)('%s: a round that begins while the call still runs joins it', async (what) => {
  const p = await withOpenRecord()
  let release = () => {}
  try {
    fault.running = false
    fault.holder.add(what)
    fault.tried = []
    fault.hold = new Promise<void>((r) => { release = r })
    for (let i = 0; i < 3; i++) p.foreground()
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
    expect(count(what)()).toBe(1)
    release()
    await p.settle()
    expect(count(what)()).toBe(1)
  } finally { release(); calm(); await p.close() }
})

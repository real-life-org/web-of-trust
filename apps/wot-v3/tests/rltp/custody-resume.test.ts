// @vitest-environment node
// A failed resume hands nothing over (Delivery RLTP-DEL-6130, 6135; lib 0.6.0 pendingTransport
// answers not-resumed until a resume of the opening completed). Review 421 R7-1: a failed tick or
// resume at opening must not let a kept copy go out.
// And the timer's round: tick, then resume, each on its own. A failure of one stops neither the other nor
// the next round.
import { expect, it, vi } from 'vitest'
import { DAY, T0, counting, isAck, pair } from './pair'

const fault = vi.hoisted(() => ({
  resume: false, tick: false,
  /** the next due time a call names, after its `when`; null: the holder's own answer */
  tickDue: null as number | null, resumeDue: null as number | null,
  /** the calls and their ends of the holder opened last */
  calls: [] as string[], opened: 0,
}))
// the core library is the adapter's alone (architecture §0.1): the test sees it only through the mock
interface HolderLike { resume(when: number): Promise<unknown>; tick(when: number): Promise<unknown>; readonly closed: boolean }
vi.mock('@real-life/trust-protocol', async (importOriginal) => {
  const lib = await importOriginal<{ createHolder: (...args: unknown[]) => Promise<HolderLike>; InfraError: new (code: string, message: string) => Error }>()
  return {
    ...lib,
    createHolder: async (...args: unknown[]) => {
      const h = await lib.createHolder(...args)
      const mine = ++fault.opened
      fault.calls = []
      const note = (what: string) => { if (mine === fault.opened) fault.calls.push(what) }
      const call = async (name: 'tick' | 'resume', run: () => Promise<unknown>, when: number, due: number | null) => {
        note(name)
        try {
          if (fault[name]) throw new lib.InfraError('store-capacity', 'injected')
          const r = await run() as object
          note(`${name} ok`)
          return due === null ? r : { ...r, nextDueAt: when + due }
        } catch (e) {
          note(`${name} failed`)
          throw e
        }
      }
      // the holder is frozen: a wrapper with the same methods, resume and tick switchable
      const w: HolderLike = {
        ...h,
        resume: (when: number) => call('resume', () => h.resume(when), when, fault.resumeDue),
        tick: (when: number) => call('tick', () => h.tick(when), when, fault.tickDue),
        get closed() {
          return h.closed
        },
      }
      return w
    },
  }
})

it('resume failing at opening: nothing goes out until a resume completes, then the holder decides (resume fails)', async () => {
  const seen: { digest: string; type: string }[] = []
  const p = await pair(counting(seen))
  try {
    p.carrier.setOnline('A', false)
    expect((await p.scan()).ok).toBe(true)
    await p.settle()
    const doc = seen.find((o) => !isAck(o))!.digest
    fault.resume = true
    await p.reopen(true)
    p.carrier.setOnline('A', true)
    await p.rounds(5)
    expect(count(seen, doc)).toBe(1)
    expect(p.B().models()!.decisions).toHaveLength(0)
    fault.resume = false
    await p.rounds(5)
    expect(count(seen, doc)).toBe(2)
    expect(p.B().models()!.decisions).toHaveLength(1)
  } finally { fault.resume = false; await p.close() }
})

it('tick and resume failing after the deadline passed while closed: the expired copy never goes out (421 R7-1)', async () => {
  const seen: { digest: string; type: string }[] = []
  const p = await pair(counting(seen))
  try {
    p.carrier.setOnline('A', false)
    expect((await p.scan()).ok).toBe(true)
    await p.settle()
    const doc = seen.find((o) => !isAck(o))!.digest
    await p.shutdownA()
    p.clock.advance(8 * DAY)
    fault.resume = true
    fault.tick = true
    await p.reopen(true)
    p.carrier.setOnline('A', true)
    await p.rounds(3)
    fault.resume = false
    fault.tick = false
    await p.rounds(3)
    expect(count(seen, doc)).toBe(1)
    expect(p.B().models()!.decisions).toHaveLength(0)
  } finally { fault.resume = false; fault.tick = false; await p.close() }
})

it('only the tick failing after the deadline passed while closed: the expired document does not leave, the resume gave it up', async () => {
  const seen: { digest: string; type: string }[] = []
  const p = await pair(counting(seen))
  try {
    p.carrier.setOnline('A', false)
    expect((await p.scan()).ok).toBe(true)
    await p.settle()
    const doc = seen.find((o) => !isAck(o))!.digest
    const before = count(seen, doc)
    await p.shutdownA()
    p.clock.advance(8 * DAY)
    fault.tick = true
    p.carrier.setOnline('A', true)
    await p.reopen(true)
    await p.rounds(3)
    expect(fault.calls).toContain('resume ok')
    expect(count(seen, doc)).toBe(before)
    expect(p.B().models()!.decisions).toHaveLength(0)
    expect((await p.state()).outbox[doc]!.history.at(-1)).toMatchObject({ status: 'failed', reason: 'expired-by-adapter-policy' })
  } finally { calm(); await p.close() }
})

it('only the tick failing while the deadline passes in a running opening: the unanswered document does not leave after it', async () => {
  const seen: { digest: string; type: string }[] = []
  // the carrier takes every document and never answers
  const p = await pair(counting(seen, () => false))
  try {
    expect((await p.scan()).ok).toBe(true)
    await p.settle()
    const doc = seen.find((o) => !isAck(o))!.digest
    fault.tick = true
    await p.reopen(true)
    const opened = count(seen, doc)
    p.clock.advance(T0 + 7 * DAY - 1000 - p.clock.now())
    await p.settle()
    // a second before its deadline it still leaves
    const last = count(seen, doc)
    expect(last).toBeGreaterThan(opened)
    p.clock.advance(1000)
    await p.settle()
    await p.rounds(10)
    expect(count(seen, doc)).toBe(last)
  } finally { calm(); await p.close() }
})

const calm = () => Object.assign(fault, { resume: false, tick: false, tickDue: null, resumeDue: null })
/** the calls of the rounds in `ms` more of the clock, without a foreground or a network change */
async function round(p: Awaited<ReturnType<typeof pair>>, ms: number) {
  fault.calls = []
  p.clock.advance(ms)
  await p.settle()
  return fault.calls
}
const OK = ['tick', 'tick ok', 'resume', 'resume ok']

it('timer: a tick that fails does not stop the resume of its round, and what waited goes out; the tick is tried again', async () => {
  const seen: { digest: string; type: string }[] = []
  const p = await pair(counting(seen))
  try {
    p.carrier.setOnline('A', false)
    expect((await p.scan()).ok).toBe(true)
    await p.settle()
    const doc = seen.find((o) => !isAck(o))!.digest
    // tick and resume fail at the opening: nothing goes out yet
    fault.tick = fault.resume = true
    await p.reopen(true)
    p.carrier.setOnline('A', true)
    await p.settle()
    expect(count(seen, doc)).toBe(1)
    // from here on only the tick fails: the timer's next round sends
    fault.resume = false
    expect(await round(p, 1000)).toEqual(['tick', 'tick failed', 'resume', 'resume ok'])
    expect(count(seen, doc)).toBe(2)
    expect(p.B().models()!.decisions).toHaveLength(1)
    // the second failure in a row: two seconds
    expect(await round(p, 1999)).toEqual([])
    fault.tick = false
    expect(await round(p, 1)).toEqual(OK)
  } finally { calm(); await p.close() }
})

it('timer: a tick that fails leaves the due time its resume named', async () => {
  const p = await pair()
  try {
    fault.tick = true
    fault.resumeDue = 400
    await p.reopen(true)
    expect(await round(p, 399)).toEqual([])
    // the tick waits for its own pause
    expect(await round(p, 1)).toEqual(['resume', 'resume ok'])
  } finally { calm(); await p.close() }
})

it('timer: a resume that fails leaves the due time its tick named; without one the round comes back after the pause', async () => {
  const p = await pair()
  try {
    fault.resume = true
    fault.tickDue = 300
    await p.reopen(true)
    expect(await round(p, 299)).toEqual([])
    fault.tickDue = null
    // the resume waits for its own pause: a second from its failure, then two
    expect(await round(p, 1)).toEqual(['tick', 'tick ok'])
    expect(await round(p, 699)).toEqual([])
    expect(await round(p, 1)).toEqual(['tick', 'tick ok', 'resume', 'resume failed'])
    expect(await round(p, 1999)).toEqual([])
    fault.resume = false
    expect(await round(p, 1)).toEqual(OK)
  } finally { calm(); await p.close() }
})

it('timer: both fail, round after round, and it fires again, the tick ended before the resume begins', async () => {
  const p = await pair()
  try {
    fault.tick = fault.resume = true
    await p.reopen(true)
    for (const pause of [1000, 2000, 4000]) {
      expect(await round(p, pause - 1)).toEqual([])
      expect(await round(p, 1)).toEqual(['tick', 'tick failed', 'resume', 'resume failed'])
    }
    fault.tick = fault.resume = false
    expect(await round(p, 8000)).toEqual(OK)
  } finally { calm(); await p.close() }
})

/** the pauses between the rounds of `seconds` more of the clock, in seconds; every round is checked to be `calls` */
async function pauses(p: Awaited<ReturnType<typeof pair>>, seconds: number, calls: readonly string[]) {
  const out: number[] = []
  let last = 0
  for (let s = 1; s <= seconds; s++) {
    const got = await round(p, 1000)
    if (got.length === 0) continue
    expect(got).toEqual(calls)
    out.push(s - last)
    last = s
  }
  return out
}
it.each([
  ['the foreground, four times', async (p) => { for (let i = 0; i < 4; i++) { p.foreground(); await p.settle() } }],
  ['the foreground, four times at once', async (p) => { for (let i = 0; i < 4; i++) p.foreground(); await p.settle() }],
  ['the network, four times', async (p) => { for (let i = 0; i < 4; i++) { p.carrier.setOnline('A', false); await p.settle(); p.carrier.setOnline('A', true); await p.settle() } }],
  ['an opening after a close', async (p) => { p.foreground(); await p.settle(); await p.reopen(true) }],
  ['a lock and an unlock', async (p) => { p.foreground(); await p.settle(); await p.reopen() }],
] as [string, (p: Awaited<ReturnType<typeof pair>>) => Promise<void>][])('one timer: after %s the next due time brings one round', async (_, back) => {
  const p = await pair()
  try {
    fault.tickDue = 10_000
    await p.reopen(true)
    await back(p)
    expect(await round(p, 9999)).toEqual([])
    expect(await round(p, 1)).toEqual(OK)
    // and that round leaves one
    expect(await round(p, 10_000)).toEqual(OK)
  } finally { calm(); await p.close() }
})

it('one timer: after a close none fires', async () => {
  const p = await pair()
  try {
    fault.tickDue = 10_000
    await p.reopen(true)
    p.foreground()
    await p.settle()
    await p.shutdownA()
    expect(await round(p, 60_000)).toEqual([])
  } finally { calm(); await p.close() }
})

/** the seconds, of `seconds` more of the clock, in which each call ran */
async function ran(p: Awaited<ReturnType<typeof pair>>, seconds: number) {
  const out = { tick: [] as number[], resume: [] as number[] }
  for (let s = 1; s <= seconds; s++) for (const c of await round(p, 1000)) if (c === 'tick' || c === 'resume') out[c].push(s)
  return out
}
const GROWING = [1, 2, 4, 8, 16, 32, 60, 60, 60]
const TICK_FAILS = ['tick', 'tick failed', 'resume', 'resume ok']
const RESUME_FAILS = ['tick', 'tick ok', 'resume', 'resume failed']

it.each([['tick', TICK_FAILS], ['resume', RESUME_FAILS]] as const)('back-off: only the %s fails, for good: the pauses double from one second and stay at a minute; one success begins them anew', async (call, calls) => {
  const p = await pair()
  try {
    fault[call] = true
    await p.reopen(true)
    expect(await pauses(p, 250, calls)).toEqual(GROWING)
    // the round at 303 s succeeds and names a time: the failure after it is a first one
    fault[call] = false
    fault.tickDue = 5000
    expect(await round(p, 53_000)).toEqual(OK)
    fault.tickDue = null
    fault[call] = true
    expect(await pauses(p, 12, calls)).toEqual([5, 1, 2, 4])
  } finally { calm(); await p.close() }
})

it.each([['tick', 'resume'], ['resume', 'tick']] as const)('back-off: the %s fails, the %s names a time every three seconds: that one runs at its times, the failing one only after its own pauses', async (call, other) => {
  const p = await pair()
  try {
    fault[call] = true
    fault[other === 'tick' ? 'tickDue' : 'resumeDue'] = 3000
    await p.reopen(true)
    const got = await ran(p, 70)
    expect(got[call]).toEqual([1, 3, 7, 15, 31, 63])
    // every three seconds from the last time it ran, which is also each round the failing one brings
    expect(got[other]).toEqual([1, 3, 6, 7, 10, 13, 15, 18, 21, 24, 27, 30, 31, 34, 37, 40, 43, 46, 49, 52, 55, 58, 61, 63, 66, 69])
  } finally { calm(); await p.close() }
})

it('back-off: each call counts its own failures: a tick failing for the first time comes back after a second, however long the resume fails', async () => {
  const p = await pair()
  try {
    fault.resume = true
    await p.reopen(true)
    expect(await pauses(p, 15, RESUME_FAILS)).toEqual([1, 2, 4, 8])
    fault.tick = true
    expect(await ran(p, 50)).toEqual({ tick: [16, 17, 19, 23, 31, 47], resume: [16, 48] })
  } finally { calm(); await p.close() }
})

it('back-off: two rounds at once whose tick fails count as one failure', async () => {
  const p = await pair()
  try {
    fault.tick = true
    await p.reopen(true)
    for (let i = 0; i < 3; i++) p.foreground()
    await p.settle()
    expect(await pauses(p, 7, TICK_FAILS)).toEqual([1, 2, 4])
  } finally { calm(); await p.close() }
})

it('back-off: a clock set back does not hold a failing call for longer than the cap', async () => {
  let refuse = false
  const p = await pair((t) => ({ ...t, submit(out) { if (refuse) throw Error('refused'); t.submit(out) } }))
  try {
    fault.tick = true
    await p.reopen(true)
    expect(await round(p, 1000)).toEqual(TICK_FAILS)
    // the pause ends two seconds after a time that now lies a day ahead
    p.clock.rewind(DAY)
    fault.tick = false
    // a carrier that refuses brings a round a second from now
    refuse = true
    expect((await p.scan()).ok).toBe(true)
    await p.settle()
    refuse = false
    expect(await round(p, 1000)).toEqual(OK)
  } finally { calm(); await p.close() }
})

it('back-off: a return to the foreground tries at once and begins the pauses anew, and however often, one timer stays; so does an opening', async () => {
  const p = await pair()
  try {
    fault.tick = true
    await p.reopen(true)
    expect(await pauses(p, 40, TICK_FAILS)).toEqual([1, 2, 4, 8, 16])
    for (let i = 0; i < 5; i++) {
      fault.calls = []
      p.foreground()
      await p.settle()
      expect(fault.calls).toEqual(TICK_FAILS)
      if (i < 4) await round(p, 500)
    }
    expect(await pauses(p, 250, TICK_FAILS)).toEqual(GROWING)
    await p.reopen(true)
    expect(await pauses(p, 7, TICK_FAILS)).toEqual([1, 2, 4])
  } finally { calm(); await p.close() }
})

it('back-off: five minutes of a tick that fails hand an unanswered document over fourteen times, not three hundred', async () => {
  const seen: { digest: string; type: string }[] = []
  // the carrier takes every document and never answers
  const p = await pair(counting(seen, () => false))
  try {
    expect((await p.scan()).ok).toBe(true)
    await p.settle()
    const doc = seen.find((o) => !isAck(o))!.digest
    fault.tick = true
    await p.reopen(true)
    const before = count(seen, doc)
    const after = await ran(p, 300)
    expect(after).toEqual({
      tick: [1, 3, 7, 15, 31, 63, 123, 183, 243],
      // the rounds the tick brings, and at 30, 90, 120, 210 and 240 seconds the holder's own due times (its resends)
      resume: [1, 3, 7, 15, 30, 31, 63, 90, 120, 123, 183, 210, 240, 243],
    })
    // the first sending and the opening's; then one in each round
    expect([before, count(seen, doc)]).toEqual([2, 2 + after.resume.length])
  } finally { calm(); await p.close() }
})

function count(seen: { digest: string }[], d: string) {
  return seen.filter((x) => x.digest === d).length
}

// @vitest-environment node
// A failed resume hands nothing over (Delivery RLTP-DEL-6130, 6135; lib 0.6.0 pendingTransport
// answers not-resumed until a resume of the opening completed). Review 421 R7-1: a failed tick or
// resume at opening must not let a kept copy go out.
// And the timer's round: tick, then resume, each on its own. A failure of one stops neither the other nor
// the next round.
import { expect, it, vi } from 'vitest'
import { DAY, counting, isAck, pair } from './pair'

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

const calm = () => Object.assign(fault, { resume: false, tick: false, tickDue: null, resumeDue: null })
/** the calls of the rounds in `ms` more of the clock, without a foreground or a network change */
async function round(p: Awaited<ReturnType<typeof pair>>, ms: number) {
  fault.calls = []
  p.clock.advance(ms)
  await p.settle()
  return fault.calls
}
const OK = ['tick', 'tick ok', 'resume', 'resume ok']

it('timer: a tick that fails does not stop the resume of its round, and what waited goes out; the tick is tried again after a second', async () => {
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
    expect(await round(p, 999)).toEqual([])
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
    expect(await round(p, 1)).toEqual(['tick', 'tick failed', 'resume', 'resume ok'])
  } finally { calm(); await p.close() }
})

it('timer: a resume that fails leaves the due time its tick named; without one the round comes back after a second', async () => {
  const p = await pair()
  try {
    fault.resume = true
    fault.tickDue = 300
    await p.reopen(true)
    expect(await round(p, 299)).toEqual([])
    fault.tickDue = null
    expect(await round(p, 1)).toEqual(['tick', 'tick ok', 'resume', 'resume failed'])
    expect(await round(p, 999)).toEqual([])
    fault.resume = false
    expect(await round(p, 1)).toEqual(OK)
  } finally { calm(); await p.close() }
})

it('timer: both fail, round after round, and it fires again each second, the tick ended before the resume begins', async () => {
  const p = await pair()
  try {
    fault.tick = fault.resume = true
    await p.reopen(true)
    for (let i = 0; i < 3; i++) {
      expect(await round(p, 999)).toEqual([])
      expect(await round(p, 1)).toEqual(['tick', 'tick failed', 'resume', 'resume failed'])
    }
    fault.tick = fault.resume = false
    expect(await round(p, 1000)).toEqual(OK)
  } finally { calm(); await p.close() }
})

function count(seen: { digest: string }[], d: string) {
  return seen.filter((x) => x.digest === d).length
}

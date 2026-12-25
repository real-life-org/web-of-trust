// @vitest-environment node
// The rule of the rounds (session.ts), for every item of every source: (a) what failed is not tried again inside
// its own pause, (b) what is outside its pause is tried in the next round, whatever else failed, (c) there is at
// most one round timer, and one while anything is paused, (d) no pause is longer than a minute.
import { afterEach, expect, it, vi } from 'vitest'
import { DAY, pair } from './pair'
import type { AppWrite } from '../../src/adapters/rltp/app-db'
import type * as AppDbModule from '../../src/adapters/rltp/app-db'
import type { IntentRecord } from '../../src/adapters/rltp/journal'

/** The items: `tick`, `resume`, `read` (the journal's), `purge`, `view` (what the holder keeps for transport),
 *  `record <actId>`, `carrier <digest>`, `report <digest>`. */
const world = vi.hoisted(() => ({
  opened: 0,
  now: (): number => 0,
  fails: (item: string): boolean => item === '',
  /** every attempt at an item, as it ended */
  log: [] as { at: number; item: string; ok: boolean }[],
}))
/** the item is tried now: whether it fails */
const attempt = (item: string): boolean => {
  const ok = !world.fails(item)
  world.log.push({ at: world.now(), item, ok })
  return !ok
}
type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>
vi.mock('@real-life/trust-protocol', async (importOriginal) => {
  const lib = await importOriginal<{ createHolder: (...args: unknown[]) => Promise<Methods & { readonly closed: boolean }> }>()
  return {
    ...lib,
    createHolder: async (...args: unknown[]) => {
      const h = await lib.createHolder(...args)
      const mine = ++world.opened
      const over = (name: string, item: (arg: { digest: string }) => string) => (...a: unknown[]) =>
        mine === world.opened && attempt(item(a[0] as never)) ? Promise.reject(Error(`${name}: injected`)) : h[name]!(...a)
      return {
        ...h,
        tick: over('tick', () => 'tick'),
        resume: over('resume', () => 'resume'),
        pendingTransport: over('pendingTransport', () => 'view'),
        report: over('report', (r) => `report ${r.digest}`),
        // the check before the hand-over fails for some documents, the carrier refuses the others (`submit`)
        handOver: (...a: unknown[]) => {
          const { digest } = a[0] as { digest: string }
          const here = mine === world.opened && digest.charCodeAt(digest.length - 2) % 2 === 0
          return here && world.fails(`carrier ${digest}`) && attempt(`carrier ${digest}`) ? Promise.reject(Error('handOver: injected')) : h.handOver!(...a)
        },
        get closed() { return h.closed },
      }
    },
  }
})
vi.mock('../../src/adapters/rltp/app-db', async (importOriginal) => {
  const lib = await importOriginal<typeof AppDbModule>()
  return { ...lib, idbAppDb: (opts: Parameters<typeof lib.idbAppDb>[0]) => {
    const db = lib.idbAppDb(opts)
    if (!opts.name.endsWith('-A')) return db
    return { ...db, async write(writes: readonly AppWrite[]) {
      const intents = writes.filter((w) => w.store === 'intents')
      if (intents.length > 0 && intents.every((w) => w.value === null) && attempt('purge')) throw Error('purge: injected')
      const r = intents[0]?.value as IntentRecord | undefined
      if (r?.command === 'send') {
        const item = `record ${r.actId}`
        // one execution is one attempt: it fails where it starts or, for some records, where its result is written
        const late = r.actId.charCodeAt(r.actId.length - 1) % 2 === 0
        if (r.state === 'running' && !late && world.fails(item) && attempt(item)) throw Error('running: injected')
        if ((r.state === 'done' || r.state === 'expired') && attempt(item)) throw Error('end: injected')
      }
      if (r?.command === 'confirmCard' && r.state === 'done' && attempt(`record ${r.actId}`)) throw Error('end: injected')
      return db.write(writes)
    }, async readAll() {
      if (/readJournal/.test(new Error().stack ?? '') && attempt('read')) throw Error('read: injected')
      return db.readAll()
    } }
  } }
})
const calm = () => { world.fails = () => false }
afterEach(calm)

type Pair = Awaited<ReturnType<typeof pair>>
/** A and B know each other, B is away; `rounds` are the live round timers of A, `given` what A's carrier was given */
async function start() {
  calm()
  const rounds = new Set<{ at: number }>()
  const given: string[] = []
  const p: Pair = await pair(
    (t) => ({ ...t, submit(out) {
      const { digest } = out[0]!
      if (attempt(`carrier ${digest}`)) throw Error('submit: injected')
      given.push(digest)
      t.submit(out)
    } }),
    undefined,
    (c) => ({ ...c, setTimer(at, cb) {
      if (!/\bschedule\b/.test(new Error().stack ?? '')) return c.setTimer(at, cb)
      const t = { at }
      rounds.add(t)
      const cancel = c.setTimer(at, () => { rounds.delete(t); cb() })
      return () => { rounds.delete(t); cancel() }
    } }),
  )
  world.now = () => p.clock.now()
  await p.scan()
  await p.settle()
  const bId = p.B().models()!.contacts[0]!.id
  await p.B().intent('counterVerify', bId, 'counter', { contactId: bId }).done
  await p.settle()
  p.carrier.setOnline('B', false)
  // A is the holder opened last
  await p.reopen(true)
  const aId = p.A().models()!.contacts[0]!.id
  const send = async (key: string) => {
    await p.A().intent('send', `c:${aId}`, `send|${key}`, { contactId: aId, text: key, draftKey: key }).done
    await p.settle()
  }
  const step = async (ms: number) => { p.clock.advance(ms); await p.settle() }
  world.log = []
  given.length = 0
  return { p, rounds, given, send, step }
}
const items = (kind: string) => [...new Set(world.log.map((x) => x.item).filter((i) => i.startsWith(`${kind} `)))]
/** the seconds after `t0` at which the item was tried */
const tries = (item: string, t0: number) => world.log.filter((x) => x.item === item && x.at > t0).map((x) => (x.at - t0) / 1000)

it.each(['carrier', 'report', 'record'] as const)('%s: one that keeps failing does not hold up another that works again', async (kind) => {
  const { p, send, step } = await start()
  try {
    world.fails = (i) => i.startsWith(`${kind} `)
    await send('one')
    await send('two')
    await step(1000)
    // in the order they are retried: the one retried first keeps failing
    const [first, second] = [...new Set(world.log.filter((x) => x.at === p.clock.now() && x.item.startsWith(`${kind} `)).map((x) => x.item))]
    expect(tries(second!, 0).length).toBe(2)
    world.fails = (i) => i === first
    const t0 = p.clock.now()
    for (const s of [2, 4, 8, 16, 32, 60]) await step(s * 1000)
    expect(tries(first!, t0)).toEqual([2, 6, 14, 30, 62, 122])
    // at its next turn, beside the first's failure
    expect(tries(second!, t0)[0]).toBe(2)
    expect(world.log.filter((x) => x.item === second).slice(-1)[0]!.ok).toBe(true)
  } finally { calm(); await p.close() }
})

it.each(['carrier', 'report', 'record'] as const)('%s: several that began to fail at different times keep each its own pauses', async (kind) => {
  const { p, send, step } = await start()
  try {
    world.fails = (i) => i.startsWith(`${kind} `)
    const began: number[] = []
    for (const key of ['one', 'two', 'three', 'four']) {
      began.push(p.clock.now())
      await send(key)
      for (let i = 0; i < 6; i++) await step(100)
    }
    for (let i = 0; i < 700; i++) await step(100)
    // (the holder's own resend of an older document may join them later)
    const all = began.map((at) => world.log.find((x) => x.at === at && x.item.startsWith(`${kind} `))!.item)
    expect(new Set(all).size).toBe(4)
    all.forEach((item, i) => expect(tries(item, began[i]!), item).toEqual([1, 3, 7, 15, 31, 63]))
  } finally { calm(); await p.close() }
}, 60_000)

it('carrier: what is due together goes out in the order of the holder', async () => {
  const { p, given, send, step } = await start()
  try {
    world.fails = (i) => i.startsWith('carrier ')
    for (const key of ['one', 'two', 'three', 'four']) await send(key)
    const view = items('carrier')
    await step(1000)
    calm()
    given.length = 0
    await step(2000)
    const at = p.clock.now()
    const tried = [...new Set(world.log.filter((x) => x.at === at && x.item.startsWith('carrier ')).map((x) => x.item))]
    expect([...tried].sort()).toEqual([...view].sort())
    expect(given.map((d) => `carrier ${d}`)).toEqual(tried)
    // twice the same order: the attempt before went through the holder's list too
    const before = [...new Set(world.log.filter((x) => x.at === at - 2000 && x.item.startsWith('carrier ')).map((x) => x.item))]
    expect(tried).toEqual(before)
  } finally { calm(); await p.close() }
})

it('journal: a deletion that fails does not hold up an open record', async () => {
  const { p, send, step } = await start()
  try {
    // finished records past their retention, and the deletion fails
    world.fails = (i) => i === 'purge'
    await step(30 * DAY)
    world.fails = (i) => i === 'purge' || i.startsWith('record ')
    await send('one')
    world.fails = (i) => i === 'purge'
    await step(1000)
    expect(world.log.filter((x) => x.item === 'purge').some((x) => x.ok)).toBe(false)
    expect((await p.intents()).filter((r) => r.command === 'send').map((r) => r.state)).toEqual(['done'])
  } finally { calm(); await p.close() }
})

it('journal: an act a person confirmed, committed but its end not written, is finished by the clock', async () => {
  const { p, step } = await start()
  try {
    world.fails = (i) => i.startsWith('record ')
    const t0 = p.clock.now()
    expect(await p.scan()).toMatchObject({ ok: false, error: { code: 'unknown-outcome' } })
    await p.settle()
    const [item] = items('record')
    for (let i = 0; i < 20; i++) await step(1000)
    expect(tries(item!, t0)).toEqual([1, 3, 7, 15])
    calm()
    await step(11_000)
    expect((await p.intents()).filter((r) => r.command === 'confirmCard' && `record ${r.actId}` === item).map((r) => r.state)).toEqual(['done'])
    // the same past the limit, where the record would expire
    world.fails = (i) => i.startsWith('record ')
    await p.scan()
    await p.settle()
    const late = items('record').find((i) => i !== item)!
    await step(90 * DAY)
    calm()
    for (let i = 0; i < 60; i++) await step(1000)
    expect((await p.intents()).filter((r) => `record ${r.actId}` === late).map((r) => r.state)).toEqual(['done'])
  } finally { calm(); await p.close() }
})

/** what must be well before the item can be tried */
const NEEDS = (item: string): string[] => {
  const [kind, id] = item.split(' ')
  if (kind === 'view' || kind === 'read') return ['resume']
  if (kind === 'record') return ['resume', 'read']
  if (kind === 'purge') return ['read']
  if (kind === 'carrier') return ['resume', 'view', `report ${id}`]
  if (kind === 'report') return ['resume', 'view', `carrier ${id}`]
  return []
}
it.each(Array.from({ length: 16 }, (_, i) => i + 1))('random failures and recoveries (seed %i): the four rules hold at every step', async (seed) => {
  let x = seed * 2654435761 >>> 0
  const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32 }
  const { p, rounds, send, step } = await start()
  try {
    const { log } = world
    const state = new Map<string, boolean>()
    /** what the log says of each item that failed last: its failures in a row, and the end of its pause */
    const failed = new Map<string, { n: number; at: number; until: number }>()
    let read = 0
    const check = (what: string) => {
      for (; read < log.length; read++) {
        const { at, item, ok } = log[read]!
        const f = failed.get(item)
        // two passes may read beside each other: the second began before the first had failed
        if (f && item === 'read' && at === f.at) continue
        if (f) expect(at, `(a) ${item} inside its pause, ${what}`).toBeGreaterThanOrEqual(f.until)
        if (ok) failed.delete(item)
        else failed.set(item, { n: (f?.n ?? 0) + 1, at, until: at + Math.min(60_000, 1000 * 2 ** (f?.n ?? 0)) })
      }
      const now = p.clock.now()
      // what waits for something else in its pause has its turn in the round at that one's end
      const own = [...failed].filter(([item]) => !NEEDS(item).some((n) => (failed.get(n)?.until ?? 0) > now))
      for (const [item, f] of own) expect(f.until, `(b) ${item} was due and not tried, ${what}`).toBeGreaterThan(now)
      expect(rounds.size, `(c) round timers, ${what}`).toBeLessThanOrEqual(1)
      const ends = own.map(([, f]) => f.until)
      if (ends.length > 0) expect([...rounds][0]?.at ?? Infinity, `(c) the round at the end of the next pause, ${what}`).toBeLessThanOrEqual(Math.min(...ends))
    }
    // two records whose act never started pass their limit, and finished ones their retention
    world.fails = (i) => i.startsWith('record ')
    await send('old one')
    await send('old two')
    check('at first')
    const often = 0.2 + rnd() * 0.5
    world.fails = (i) => {
      if (!state.has(i)) state.set(i, rnd() < often)
      return state.get(i)!
    }
    await step(90 * DAY)
    check('past the limit')
    for (let i = 0; i < 90; i++) {
      for (const k of state.keys()) if (rnd() < 0.12) state.set(k, rnd() < often)
      const what = rnd()
      let did = 'time'
      if (what < 0.12 && i < 60) {
        did = 'a message'
        await send(`m${i}`)
      } else if (what < 0.24) {
        did = 'the network'
        p.carrier.setOnline('A', false)
        await p.settle()
        p.carrier.setOnline('A', true)
        await p.settle()
      } else if (what < 0.32) {
        did = 'a commit'
        await p.A().intent('showCard', '', `show|${i}`, {}).done
        await p.settle()
      } else if (what < 0.35) {
        did = 'the foreground'
        failed.clear()
        p.foreground()
        await p.settle()
      }
      check(`${did}, step ${i}`)
      await step(Math.ceil(rnd() * 5000))
      check(`time, step ${i}`)
    }
    // the causes are gone: within one longest pause all is done, by the clock alone
    calm()
    for (let i = 0; i < 60; i++) {
      await step(1000)
      check(`calm, second ${i + 1}`)
    }
    expect([...failed.keys()], '(c) and (d): left over after a minute').toEqual([])
    expect((await p.intents()).filter((r) => r.command === 'send' && r.state !== 'done' && r.state !== 'expired')).toEqual([])
    expect(p.A().queued.get(), 'documents the holder still keeps').toBe(0)
  } finally { calm(); await p.close() }
}, 60_000)

// @vitest-environment node
// The timer's rounds while something fails for good: they come back after growing pauses, whichever part
// fails (the holder's tick or resume, the app's own journal, the carrier, a report), and nothing else that is
// due makes them denser.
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
  /** A's app store refuses to delete finished records, every write, every read of the journal */
  purge: false, write: false, read: false,
  /** A's carrier refuses the documents, the holder cannot record a report: of all of them, or of the first one it fails for only */
  submit: null as null | 'all' | 'one', report: null as null | 'all' | 'one', first: null as string | null,
  calls: [] as string[], opened: 0,
  /** every attempt that failed, by what it was at (`tick`, `expire`, `submit <digest>`): the operations themselves */
  tried: [] as string[],
  /** a call of the holder that waits before it fails */
  hold: null as Promise<void> | null,
  /** the next deletion fails, the next reading of the recovery answers, only after this */
  holdPurge: null as Promise<void> | null, holdRead: null as Promise<void> | null,
  /** the documents A's carrier was given, and the carrier's way to report on one */
  sent: [] as string[], report1: null as null | ((digest: string) => void),
}))
/** whether the call for this document fails */
const hit = (how: null | 'all' | 'one', digest: string): boolean => how === 'all' || (how === 'one' && (fault.first ??= digest) === digest)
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
        const digest = name === 'report' ? (a[0] as { digest: string }).digest : ''
        if (!fault.holder.has(name) && !(name === 'report' && hit(fault.report, digest))) return h[name]!(...a)
        fault.tried.push(name === 'report' ? `report ${digest}` : name)
        return (fault.hold ?? Promise.resolve()).then(() => Promise.reject(Error(`${name}: injected`)))
      }
      return { ...h, tick: over('tick'), resume: over('resume'), sendMessage: over('sendMessage'), replay: over('replay'), report: over('report'), get closed() { return h.closed } }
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
      const purge = fault.purge && writes.some((w) => w.store === 'intents' && w.value === null)
      if (opts.name.endsWith('-A') && (fault.write || purge)) {
        if (purge) {
          fault.tried.push('purge')
          const held = fault.holdPurge
          fault.holdPurge = null
          await held
        }
        throw Error('write: injected')
      }
      return db.write(writes)
    }, async readAll() {
      // the journal's recovery is told from the view's own reading (its sync, with a retry of its own) by who calls
      const recovery = /expireOpen|replayOpen/.test(new Error().stack ?? '')
      if (opts.name.endsWith('-A') && fault.read) {
        fault.tried.push(recovery ? 'read' : 'read for the view')
        throw Error('read: injected')
      }
      const all = await db.readAll()
      if (recovery && fault.holdRead) {
        const held = fault.holdRead
        fault.holdRead = null
        await held
      }
      return all
    } }
  } }
})

type Pair = Awaited<ReturnType<typeof pair>>
const calm = () => {
  fault.holder.clear()
  Object.assign(fault, { running: false, expire: false, purge: false, write: false, read: false, submit: null, report: null, first: null, hold: null, holdPurge: null, holdRead: null, tried: [], sent: [] })
}
/** a pair in which A wrote a message whose act never started, or whose outcome is not known: its journal record stays open */
async function withOpenRecord(state: 'journaled' | 'outcome-unknown' = 'journaled'): Promise<Pair> {
  const p = await pair((t) => ({ ...t, start(h) { fault.report1 = (digest) => h.report({ digest, status: 'accepted' } as never); t.start(h) }, submit(out) { fault.sent.push(out[0]!.digest); if (hit(fault.submit, out[0]!.digest)) { fault.tried.push(`submit ${out[0]!.digest}`); throw Error('submit: injected') } t.submit(out) } }))
  await p.scan()
  await p.settle()
  const bId = p.B().models()!.contacts[0]!.id
  await p.B().intent('counterVerify', bId, 'counter', { contactId: bId }).done
  await p.settle()
  const aId = p.A().models()!.contacts[0]!.id
  // A is the holder opened last (`fault.holder`)
  await p.reopen(true)
  if (state === 'journaled') fault.running = true
  else for (const name of ['sendMessage', 'replay']) fault.holder.add(name)
  await p.A().intent('send', `c:${aId}`, 'send|open', { contactId: aId, text: 'open', draftKey: 'open' }).done
  await p.settle()
  // its own replays are over
  for (const ms of [2000, 10_000, 60_000]) {
    p.clock.advance(ms)
    await p.settle()
  }
  return p
}
/** a person comes back to the app: what failed is tried now, and its pauses begin anew */
async function anew(p: Pair): Promise<void> {
  p.foreground()
  await p.settle()
}
/** the act of the open record can start: it goes out */
async function sendOpen(p: Pair): Promise<void> {
  fault.running = false
  await anew(p)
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
    expect(await when(p, 60, 1, 'resume')).toEqual([])
    expect(await when(p, 16, 1000, 'resume')).toEqual([1, 3, 7, 15])
    // the record was left as it is, and expires once a resume completes
    expect((await p.intents()).filter((r) => r.command === 'send').map((r) => r.state)).toEqual(['journaled'])
    fault.holder.clear()
    p.clock.advance(60_000)
    await p.settle()
    expect((await p.intents()).filter((r) => r.command === 'send').map((r) => r.state)).toEqual(['expired'])
  } finally { calm(); await p.close() }
})

/** a second pause after the other, up to the cap: the rounds of two minutes */
const PAUSED = [1, 3, 7, 15, 31, 63]
const LASTING: Record<string, { state?: 'outcome-unknown'; begin(): void }> = {
  'the write that ends a record at its limit': { begin: () => { fault.expire = true } },
  'the question to the act journal at the limit': { state: 'outcome-unknown', begin: () => { fault.holder.add('replay') } },
  'the deletion of finished records': { begin: () => { fault.purge = true } },
  'every read of the journal': { begin: () => { fault.read = true } },
  'every write of the app store': { begin: () => { fault.write = true } },
  'the write that ends a record, and the tick': { begin: () => { fault.expire = true; fault.holder.add('tick') } },
}
it.each(Object.entries(LASTING))('the journal fails for good (%s): six rounds in two minutes', async (_, { state, begin }) => {
  const p = await withOpenRecord(state)
  try {
    begin()
    p.clock.advance(90 * DAY)
    await p.settle()
    await anew(p)
    expect(await when(p, 120, 1000, 'resume')).toEqual(PAUSED)
  } finally { calm(); await p.close() }
})

/** A sends a message to B, who is away: it stays unanswered */
async function unanswered(p: Pair, key = 'two'): Promise<void> {
  p.carrier.setOnline('B', false)
  const aId = p.A().models()!.contacts[0]!.id
  await p.A().intent('send', `c:${aId}`, `send|${key}`, { contactId: aId, text: key, draftKey: key }).done
  await p.settle()
}
it.each([['submit', 'all'], ['submit', 'one'], ['report', 'all'], ['report', 'one']] as const)('the %s of a document fails for good (%s of them): at most nine rounds in two minutes', async (what, how) => {
  const p = await withOpenRecord()
  try {
    await sendOpen(p)
    fault[what] = how
    await unanswered(p)
    // by the pauses, and at 30, 90 and 91 seconds the holder's own due times (its resends)
    expect(await when(p, 120, 1000, 'resume')).toEqual([1, 3, 7, 15, 30, 31, 63, 90])
  } finally { calm(); await p.close() }
})

it('once the journal worked again, its next failure is a first one', async () => {
  const p = await withOpenRecord()
  try {
    await sendOpen(p)
    await unanswered(p)
    fault.read = true
    p.foreground()
    await p.settle()
    expect(await when(p, 20, 1000, 'resume')).toEqual([1, 3, 7, 15])
    fault.read = false
    await when(p, 11, 1000, 'resume')
    fault.read = true
    // the next pass, at a return of the network, is the one that fails
    await network(p)
    expect((await when(p, 8, 1000, 'resume')).slice(0, 3)).toEqual([1, 3, 7])
  } finally { calm(); await p.close() }
})
it.each(['submit', 'report'] as const)('once every %s worked again, the next failure is a first one', async (what) => {
  const p = await withOpenRecord()
  try {
    await sendOpen(p)
    fault[what] = 'all'
    await unanswered(p)
    expect(await when(p, 20, 1000, 'resume')).toEqual([1, 3, 7, 15])
    fault[what] = null
    await when(p, 20, 1000, 'resume')
    fault[what] = 'all'
    await unanswered(p, 'three')
    expect((await when(p, 8, 1000, 'resume')).slice(0, 3)).toEqual([1, 3, 7])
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
  await p.A().intent('showCard', '', `show|${Math.random()}`, {}).done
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

it.each([
  ['the expiry write', 'expire', undefined, () => { fault.expire = true }],
  ['the question to the act journal', 'replay', 'outcome-unknown', () => { fault.holder.add('replay') }],
  ['the deletion', 'purge', undefined, () => { fault.purge = true }],
  ['the reading', 'read', undefined, () => { fault.read = true }],
] as const)('journal: %s is tried once, then once at the end of each pause, whatever happens between', async (_, what, state, begin) => {
  const p = await withOpenRecord(state)
  try {
    begin()
    p.clock.advance(90 * DAY)
    await p.settle()
    fault.tried = []
    await anew(p)
    await oncePerPause(p, count(what))
  } finally { calm(); await p.close() }
})

it('journal: the expiry write of a replay the library does not know, before the limit, is tried once per pause too', async () => {
  const p = await withOpenRecord('outcome-unknown')
  try {
    // the act never ran, and the library says so now
    fault.holder.clear()
    fault.expire = true
    fault.tried = []
    await anew(p)
    await oncePerPause(p, count('expire'))
  } finally { calm(); await p.close() }
})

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

it.each(['submit', 'report'] as const)('%s: tried once for a document, then once at the end of each pause, whatever happens between; another document is not held up', async (what) => {
  const p = await withOpenRecord()
  try {
    await sendOpen(p)
    fault[what] = 'one'
    fault.tried = []
    await unanswered(p)
    const doc = fault.first!
    expect(fault.tried).toEqual([`${what} ${doc}`])
    fault.calls = []
    await unanswered(p, 'three')
    expect(fault.calls, 'the other document went out and was reported').toContain('report')
    // nor is it handed over inside the pause of a report, which would only be reported again
    const handedOver = () => fault.sent.filter((d) => d === doc).length
    let [tries, sent] = [1, handedOver()]
    await oncePerPause(p, () => {
      const n = count(`${what} ${doc}`)()
      if (n === tries) expect(handedOver(), `handed over after attempt ${n}`).toBe(sent)
      else [tries, sent] = [n, handedOver()]
      return n
    })
  } finally { calm(); await p.close() }
})

it('report: one that comes by itself inside the pause of the document is not tried', async () => {
  const p = await withOpenRecord()
  try {
    await sendOpen(p)
    fault.report = 'one'
    fault.tried = []
    await unanswered(p)
    const doc = fault.first!
    fault.report1!(doc)
    await p.settle()
    expect(fault.tried).toEqual([`report ${doc}`])
  } finally { calm(); await p.close() }
})

/** A's record is past its limit, and two passes begin together: the network's, and the round's */
async function twoPasses(p: Pair, meanwhile: () => Promise<void>): Promise<void> {
  p.carrier.setOnline('A', false)
  await p.settle()
  p.clock.advance(90 * DAY)
  p.carrier.setOnline('A', true)
  for (let i = 0; i < 60; i++) await new Promise((r) => setTimeout(r, 0))
  await meanwhile()
  await p.settle()
}
it('journal: a pass that read the record before another one failed to settle it does not try it again', async () => {
  const p = await withOpenRecord()
  let release = () => {}
  try {
    fault.expire = true
    fault.tried = []
    fault.holdRead = new Promise<void>((r) => { release = r })
    await twoPasses(p, async () => {
      expect(count('expire')(), 'the other pass tried it').toBe(1)
      release()
    })
    expect(count('expire')()).toBe(1)
  } finally { release(); calm(); await p.close() }
})
it('journal: a deletion queued behind one that failed is not tried', async () => {
  const p = await withOpenRecord()
  let release = () => {}
  try {
    fault.purge = true
    fault.tried = []
    fault.holdPurge = new Promise<void>((r) => { release = r })
    await twoPasses(p, async () => {
      expect(count('purge')()).toBe(1)
      release()
    })
    expect(count('purge')()).toBe(1)
  } finally { release(); calm(); await p.close() }
})

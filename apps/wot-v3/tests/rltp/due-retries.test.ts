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
  calls: [] as string[], opened: 0, expireWrites: 0,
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
        return fault.holder.has(name) || (name === 'report' && hit(fault.report, (a[0] as { digest: string }).digest)) ? Promise.reject(Error(`${name}: injected`)) : h[name]!(...a)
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
          fault.expireWrites++
          throw Error('expiry: injected')
        }
      }
      if (opts.name.endsWith('-A') && (fault.write || (fault.purge && writes.some((w) => w.store === 'intents' && w.value === null)))) throw Error('write: injected')
      return db.write(writes)
    }, async readAll() {
      if (opts.name.endsWith('-A') && fault.read) throw Error('read: injected')
      return db.readAll()
    } }
  } }
})

type Pair = Awaited<ReturnType<typeof pair>>
const calm = () => {
  fault.holder.clear()
  Object.assign(fault, { running: false, expire: false, purge: false, write: false, read: false, submit: null, report: null, first: null, expireWrites: 0 })
}
/** a pair in which A wrote a message whose act never started, or whose outcome is not known: its journal record stays open */
async function withOpenRecord(state: 'journaled' | 'outcome-unknown' = 'journaled'): Promise<Pair> {
  const p = await pair((t) => ({ ...t, submit(out) { if (hit(fault.submit, out[0]!.digest)) throw Error('submit: injected'); t.submit(out) } }))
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
    fault.running = false
    fault[what] = how
    await unanswered(p)
    // by the pauses, and at 30, 90 and 91 seconds the holder's own due times (its resends)
    expect(await when(p, 120, 1000, 'resume')).toEqual([1, 3, 7, 15, 30, 31, 63, 90, ...(how === 'all' ? [91] : [])])
  } finally { calm(); await p.close() }
})

it('once the journal worked again, its next failure is a first one', async () => {
  const p = await withOpenRecord()
  try {
    fault.running = false
    await unanswered(p)
    fault.read = true
    p.foreground()
    await p.settle()
    expect(await when(p, 20, 1000, 'resume')).toEqual([1, 3, 7, 15])
    fault.read = false
    await when(p, 11, 1000, 'resume')
    fault.read = true
    // the holder's next due time brings the round that fails; then a second, two, four
    const [first, ...rest] = await when(p, 75, 1000, 'resume')
    expect(rest.slice(0, 3).map((s) => s - first!)).toEqual([1, 3, 7])
  } finally { calm(); await p.close() }
})
it.each(['submit', 'report'] as const)('once every %s worked again, the next failure is a first one', async (what) => {
  const p = await withOpenRecord()
  try {
    fault.running = false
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

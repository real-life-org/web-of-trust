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
  calls: [] as string[], opened: 0, expireWrites: 0,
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
        return fault.holder.has(name) ? Promise.reject(Error(`${name}: injected`)) : h[name]!(...a)
      }
      return { ...h, tick: over('tick'), resume: over('resume'), replay: over('replay'), report: over('report'), get closed() { return h.closed } }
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
      return db.write(writes)
    } }
  } }
})

type Pair = Awaited<ReturnType<typeof pair>>
const calm = () => {
  fault.holder.clear()
  Object.assign(fault, { running: false, expire: false, expireWrites: 0 })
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
  fault.running = true
  await p.A().intent('send', `c:${aId}`, 'send|open', { contactId: aId, text: 'open', draftKey: 'open' }).done
  await p.settle()
  // A is the holder opened last (`fault.holder`); the record's own replays are over
  await p.reopen(true)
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

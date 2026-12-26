// A gesture measurement that fails while A is being opened leaves no database behind: the cleanup of the page's
// own run (gesture-measure.tsx runAndClean) locks the A that is open, whichever opening it is, so none of the
// run's databases is still held when they are deleted. The failure is put at each await between the moment A is
// made and the end of its cold open, for each opening of A; and inside the making of the first A.
// @vitest-environment node
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { run, runAndClean, type Options } from '../../harness/gesture-measure'
import type * as Timing from '../../harness/gesture-timing'
import type * as Loopback from '../../harness/loopback'
import type * as Adapter from '../../src/adapters/rltp'

const fault = vi.hoisted(() => ({
  /** the await that fails, once, at the making of the `opening`th A of the run or after it */
  plan: null as { opening: number; at: 'activate' | 'published' | 'settle' } | null,
  opened: 0,
  settleFails: false,
  hits: 0,
}))

// the last step of a device's setup fails: its port has the holder open, no device comes out
vi.mock('../../src/adapters/rltp', async (original) => {
  const real = await original<typeof Adapter>()
  return {
    ...real,
    createRltpPort: (...args: Parameters<typeof real.createRltpPort>) => {
      const port = real.createRltpPort(...args)
      if (fault.plan?.at !== 'activate' || fault.opened !== 0) return port
      const activate = () => {
        fault.opened++
        fault.hits++
        return Promise.reject(new Error('forced: activate'))
      }
      return { ...port, runtime: { ...port.runtime, setup: { ...port.runtime.setup, activate } } }
    },
  }
})
// published() reads A's contacts store first: its `get` throws on the A of the planned opening
vi.mock('../../harness/loopback', async (original) => {
  const real = await original<typeof Loopback>()
  return {
    ...real,
    loopbackDevice: async (opts: Parameters<typeof real.loopbackDevice>[0]): Promise<Loopback.LoopbackDevice> => {
      const d = await real.loopbackDevice(opts)
      if (opts.id !== 'A' || ++fault.opened !== fault.plan?.opening) return d
      if (fault.plan.at === 'settle') {
        fault.settleFails = true
        return d
      }
      const get = () => {
        fault.hits++
        throw new Error('forced: published')
      }
      return { ...d, port: { ...d.port, stores: { ...d.port.stores, contacts: { ...d.port.stores.contacts, get } } } }
    },
  }
})
// settle() is untilCalm over the phones
vi.mock('../../harness/gesture-timing', async (original) => {
  const real = await original<typeof Timing>()
  return {
    ...real,
    untilCalm: async (...args: Parameters<typeof real.untilCalm>) => {
      if (!fault.settleFails) return real.untilCalm(...args)
      fault.settleFails = false
      fault.hits++
      throw new Error('forced: settle')
    },
  }
})

const opts = (x: Partial<Options>): Options => ({ peers: 1, msgs: 1, pending: 0, realIdb: true, memoryReads: true, only: true, ...x })

/** a stock taken as a snapshot, for the runs that restore one */
const snapshot: string[] = []
beforeAll(async () => {
  await run(opts({ realIdb: false, save: true }), null, null, () => undefined, () => undefined, {
    take: () => Promise.reject(new Error('nothing to restore')),
    give: async (lines) => {
      for await (const l of lines) snapshot.push(l)
    },
  })
}, 60_000)

let origin: IDBFactory
beforeEach(() => {
  origin = new IDBFactory()
  vi.stubGlobal('indexedDB', origin)
  vi.stubGlobal('IDBKeyRange', IDBKeyRange)
  vi.stubGlobal('window', {})
  Object.assign(fault, { plan: null, opened: 0, settleFails: false, hits: 0 })
})
afterEach(() => vi.unstubAllGlobals())

/** the page's driver: hands the snapshot over when the run waits for it */
const drive = (step: string) => {
  if (step !== 'waiting for the driver to hand over the snapshot') return
  const to = window.__wotStockIn!
  void (async () => {
    for (const l of snapshot) await to.push(l)
    to.end()
  })()
}

// which making of A is the opening: a run that builds its stock makes A once before, a restored one does not
const OPENINGS: { name: string; o: Partial<Options>; opening: number; databases: string[] }[] = [
  { name: 'the first opening on the one value, after a build', o: { holder: 'one' }, opening: 2, databases: ['app', 'holder'] },
  { name: 'the second opening on the one value, after a build', o: { holder: 'one' }, opening: 3, databases: ['app', 'holder'] },
  { name: 'the first opening on rows (the copy), after a build', o: { holder: 'rows' }, opening: 2, databases: ['app', 'holder', 'rowkey', 'rows'] },
  { name: 'the second opening on rows, after a build', o: { holder: 'rows' }, opening: 3, databases: ['app', 'holder', 'rowkey', 'rows'] },
  { name: 'the first opening on the one value, restored', o: { holder: 'one', stock: 's' }, opening: 1, databases: ['app', 'holder'] },
  { name: 'the second opening on the one value, restored', o: { holder: 'one', stock: 's' }, opening: 2, databases: ['app', 'holder'] },
  { name: 'the first opening on rows (the copy), restored', o: { holder: 'rows', stock: 's' }, opening: 1, databases: ['app', 'holder', 'rowkey', 'rows'] },
  { name: 'the second opening on rows, restored', o: { holder: 'rows', stock: 's' }, opening: 2, databases: ['app', 'holder', 'rowkey', 'rows'] },
]
const CASES = OPENINGS.flatMap((x) => (['published', 'settle'] as const).map((at) => ({ ...x, at })))

const SETUP = { name: 'the setup of A for a build', o: {}, opening: 1, at: 'activate' as const, databases: ['app', 'holder'] }

it.each([...CASES, SETUP].map((c) => [`${c.name}, failing at ${c.at}`, c] as const))('%s: every database of the run is deleted', async (_, { o, opening, at, databases }) => {
  fault.plan = { opening, at }
  const failed = await runAndClean(opts(o), null as unknown as HTMLElement, drive).then(
    () => null,
    (e: Error) => e.message,
  )
  // the run ended by the planned failure, during the planned opening
  expect(failed?.split('\n')[0]).toBe(`forced: ${at}`)
  expect(fault).toMatchObject({ opened: opening, hits: 1 })
  // what the cleanup reports: each database by its kind, and its result
  const line = /^databases of this run \(prefix (\S+)\) deleted: (.*)$/m.exec(failed!)!
  const reported = line[2]!.split(', ').map((x) => x.replace(line[1]!, '').replace(/^wot-v3-(\w+)-\S+/, '$1'))
  expect(reported.sort()).toEqual(databases.map((d) => `${d} deleted`))
  expect(failed).not.toContain('locking A failed')
  expect((await origin.databases()).map((d) => d.name)).toEqual([])
}, 60_000)

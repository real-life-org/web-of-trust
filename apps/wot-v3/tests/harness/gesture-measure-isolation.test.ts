// @vitest-environment node
// The gesture measurement with idb=real shares its origin with the app (review of #621): its device A
// works under a prefix of the run (harness/measure-scope.ts). The databases of the app and of its
// identity platform on the same origin keep their content through two runs; the run's own are gone.
import { expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { loopbackDevice, LOOPBACK_PHRASES, memoryCarrier } from '../../harness/loopback'
import { MEASURE_PREFIX, measureScope, STALE_AFTER_MS } from '../../harness/measure-scope'
import { appDbName, holderDbName } from '../../src/adapters/rltp'
import { holderRowsDbName } from '../../harness/holder-rows'
import { VAULT_DB_NAME } from '../../src/platform/seed-vault/idb'
import { LEGACY_SEED_VAULT_DB_NAME } from '../../src/platform/web/identity'
import { virtualClock } from '../../src/platform/fake'

const put = (f: IDBFactory, name: string, value: string) =>
  new Promise<void>((resolve, reject) => {
    const r = f.open(name, 1)
    r.onupgradeneeded = () => r.result.createObjectStore('s')
    r.onsuccess = () => {
      const tx = r.result.transaction('s', 'readwrite')
      tx.objectStore('s').put(value, 'k')
      tx.oncomplete = () => {
        r.result.close()
        resolve()
      }
      tx.onerror = () => reject(tx.error)
    }
    r.onerror = () => reject(r.error)
  })

/** the value under 'k', or null when the database has no store 's' */
const read = (f: IDBFactory, name: string) =>
  new Promise<string | null>((resolve, reject) => {
    const r = f.open(name)
    r.onsuccess = () => {
      const db = r.result
      if (!db.objectStoreNames.contains('s')) {
        db.close()
        return resolve(null)
      }
      const g = db.transaction('s').objectStore('s').get('k')
      g.onsuccess = () => {
        db.close()
        resolve(g.result as string)
      }
      g.onerror = () => reject(g.error)
    }
    r.onerror = () => reject(r.error)
  })

const names = async (f: IDBFactory) => (await f.databases()).map((d) => d.name!).sort()

/** the databases the app and its identity platform make on the origin */
const FOREIGN = [holderDbName('ns-user'), appDbName('ns-user'), VAULT_DB_NAME, LEGACY_SEED_VAULT_DB_NAME]

async function measuredRun(origin: IDBFactory, seed: number) {
  const scope = measureScope(origin as unknown as globalThis.IDBFactory)
  const A = await loopbackDevice({ carrier: memoryCarrier(), id: 'A', name: 'A', words: LOOPBACK_PHRASES[0], clock: virtualClock(0, 'UTC'), seed, idb: scope.idb as unknown as IDBFactory })
  // A's databases are under the prefix, and A sees them without it
  expect((await names(origin)).filter((n) => n.startsWith(scope.prefix)).sort()).toEqual([`${scope.prefix}${appDbName(A.ns)}`, `${scope.prefix}${holderDbName(A.ns)}`])
  expect(await names(scope.idb as unknown as IDBFactory)).toEqual([appDbName(A.ns), holderDbName(A.ns)])
  await A.port.runtime.lock('user')
  const { own } = await scope.clean(2000)
  expect(own.map((d) => d.result)).toEqual(['deleted', 'deleted'])
  return scope
}

it('two runs on an origin with the app\'s databases: theirs keep their content, the runs leave nothing', async () => {
  const origin = new IDBFactory()
  for (const n of FOREIGN) await put(origin, n, `content of ${n}`)
  for (const seed of [31, 55]) {
    await measuredRun(origin, seed)
    expect(await names(origin)).toEqual([...FOREIGN].sort())
    for (const n of FOREIGN) expect(await read(origin, n)).toBe(`content of ${n}`)
  }
})

it('without a listing of the origin, the run still deletes what it opened and nothing else', async () => {
  const origin = new IDBFactory()
  for (const n of FOREIGN) await put(origin, n, `content of ${n}`)
  const unlisted = { open: origin.open.bind(origin), deleteDatabase: origin.deleteDatabase.bind(origin), cmp: origin.cmp.bind(origin) }
  const scope = measureScope(unlisted as unknown as globalThis.IDBFactory)
  expect(typeof (scope.idb as { databases?: unknown }).databases).toBe('undefined')
  const A = await loopbackDevice({ carrier: memoryCarrier(), id: 'A', name: 'A', words: LOOPBACK_PHRASES[0], clock: virtualClock(0, 'UTC'), seed: 31, idb: scope.idb as unknown as IDBFactory })
  await A.port.runtime.lock('user')
  const { own, stale } = await scope.clean(2000)
  expect(own.map((d) => d.name).sort()).toEqual([`${scope.prefix}${appDbName(A.ns)}`, `${scope.prefix}${holderDbName(A.ns)}`])
  expect(stale).toEqual([])
  expect(await names(origin)).toEqual([...FOREIGN].sort())
  for (const n of FOREIGN) expect(await read(origin, n)).toBe(`content of ${n}`)
})

it('a database the run opened is deleted also when no device came out of the setup', async () => {
  const origin = new IDBFactory()
  const scope = measureScope(origin as unknown as globalThis.IDBFactory)
  await put(scope.idb as unknown as IDBFactory, holderDbName('half'), 'x')
  const { own } = await scope.clean(2000)
  expect(own).toEqual([{ name: `${scope.prefix}${holderDbName('half')}`, result: 'deleted' }])
  expect(await names(origin)).toEqual([])
})

it('leftovers of an aborted measurement run are deleted once stale, a recent run\'s are not', async () => {
  const origin = new IDBFactory()
  const now = Date.now()
  const NS = 'n0123456789abcdef'
  const t = (ms: number) => ms.toString(36)
  const old = `${MEASURE_PREFIX}${t(now - STALE_AFTER_MS - 1)}-0a0b0c0d-${holderDbName(NS)}`
  const oldApp = `${MEASURE_PREFIX}${t(now - STALE_AFTER_MS - 1)}-0a0b0c0d-${appDbName(NS)}`
  const oldRows = `${MEASURE_PREFIX}${t(now - STALE_AFTER_MS - 1)}-0a0b0c0d-${holderRowsDbName(NS)}`
  const recent = `${MEASURE_PREFIX}${t(now - 1000)}-01020304-${holderDbName(NS)}`
  // names another program could have chosen: none is a run's, whatever its middle part parses to
  const lookalikes = [
    `${MEASURE_PREFIX}notes`,
    `${MEASURE_PREFIX}notes-a-settings`,
    `${MEASURE_PREFIX}notes-a-backup`,
    `${MEASURE_PREFIX}notes-deadbeef-settings`,
    `${MEASURE_PREFIX}2024-12-01`,
    // an old time and a salt, but not a database the adapter opens
    `${MEASURE_PREFIX}${t(now - STALE_AFTER_MS - 1)}-0a0b0c0d-settings`,
    // the adapter's name, but a salt of another length, a namespace of another shape, a time before any run, one ahead
    `${MEASURE_PREFIX}${t(now - STALE_AFTER_MS - 1)}-0a0b0c-${holderDbName(NS)}`,
    `${MEASURE_PREFIX}${t(now - STALE_AFTER_MS - 1)}-0a0b0c0d-${holderDbName('x')}`,
    `${MEASURE_PREFIX}${t(Date.UTC(2020, 0, 1))}-0a0b0c0d-${holderDbName(NS)}`,
    `${MEASURE_PREFIX}${t(now + 86_400_000)}-0a0b0c0d-${holderDbName(NS)}`,
    // a leading zero: parses to the same old time, but is not how a run writes it
    `${MEASURE_PREFIX}0${t(now - STALE_AFTER_MS - 1)}-0a0b0c0d-${holderDbName(NS)}`,
  ]
  for (const n of [old, oldApp, oldRows, recent, ...lookalikes, ...FOREIGN]) await put(origin, n, n)
  const scope = measureScope(origin as unknown as globalThis.IDBFactory, { now })
  const { own, stale } = await scope.clean(2000)
  expect(own).toEqual([])
  expect(stale.map((x) => x.name).sort()).toEqual([old, oldApp, oldRows].sort())
  expect(stale.every((x) => x.result === 'deleted')).toBe(true)
  expect(await names(origin)).toEqual([recent, ...lookalikes, ...FOREIGN].sort())
  // every kept database still holds what was written to it
  for (const n of [recent, ...lookalikes, ...FOREIGN]) expect(await read(origin, n), n).toBe(n)
})

it('the databases of an older run still alive (its lock held) are kept, however old its prefix: a build may take hours', async () => {
  const origin = new IDBFactory()
  const now = Date.now()
  const NS = 'n0123456789abcdef'
  const alivePrefix = `${MEASURE_PREFIX}${(now - 3 * STALE_AFTER_MS).toString(36)}-0a0b0c0d-`
  const deadPrefix = `${MEASURE_PREFIX}${(now - 3 * STALE_AFTER_MS).toString(36)}-01020304-`
  for (const n of [`${alivePrefix}${holderDbName(NS)}`, `${deadPrefix}${holderDbName(NS)}`]) await put(origin, n, n)
  const held: string[] = [alivePrefix]
  const locks = {
    request: async (name: string, _o: unknown, fn: () => Promise<void>) => {
      held.push(name)
      await fn()
      held.splice(held.indexOf(name), 1)
    },
    query: async () => ({ held: held.map((name) => ({ name })) }),
  }
  const scope = measureScope(origin as unknown as globalThis.IDBFactory, { now, locks })
  // the run holds its own lock while it lives
  expect(held).toContain(scope.prefix)
  const { stale, alive } = await scope.clean(2000)
  expect(stale.map((x) => x.name)).toEqual([`${deadPrefix}${holderDbName(NS)}`])
  expect(alive).toEqual([`${alivePrefix}${holderDbName(NS)}`])
  expect(await names(origin)).toEqual([`${alivePrefix}${holderDbName(NS)}`])
  scope.release()
  await new Promise((r) => setTimeout(r, 0))
  expect(held).not.toContain(scope.prefix)
})

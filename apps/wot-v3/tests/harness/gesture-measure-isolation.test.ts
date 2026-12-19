// @vitest-environment node
// The gesture measurement with idb=real shares its origin with the app (review of #621): its device A
// works under a prefix of the run (harness/measure-scope.ts). The databases of the app and of its
// identity platform on the same origin keep their content through two runs; the run's own are gone.
import { expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { loopbackDevice, LOOPBACK_PHRASES, memoryCarrier } from '../../harness/loopback'
import { MEASURE_PREFIX, measureScope, STALE_AFTER_MS } from '../../harness/measure-scope'
import { appDbName, holderDbName } from '../../src/adapters/rltp'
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
  const old = `${MEASURE_PREFIX}${(now - STALE_AFTER_MS - 1).toString(36)}-0a0b0c0d-${holderDbName('x')}`
  const recent = `${MEASURE_PREFIX}${(now - 1000).toString(36)}-01020304-${holderDbName('y')}`
  const lookalike = `${MEASURE_PREFIX}notes`
  for (const n of [old, recent, lookalike, ...FOREIGN]) await put(origin, n, n)
  const scope = measureScope(origin as unknown as globalThis.IDBFactory, { now })
  const { own, stale } = await scope.clean(2000)
  expect(own).toEqual([])
  expect(stale).toEqual([{ name: old, result: 'deleted' }])
  expect(await names(origin)).toEqual([recent, lookalike, ...FOREIGN].sort())
})

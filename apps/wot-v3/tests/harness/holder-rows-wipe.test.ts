// A session on rows (harness/holder-rows.ts) writes a third database for its namespace. The opener names it, so
// the host counts it among the databases of the namespace: a delete removes it and finds nothing left, an orphan
// that has only this database is found and removed at boot. Without an opener the host knows its two, as before.
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { appDbName, holderDbName } from '../../src/adapters/rltp'
import { rltpHolderHost } from '../../src/adapters/rltp/host'
import type { HolderOpener } from '../../src/adapters/rltp/session'
import { memoryCarrier } from '../../src/adapters/rltp/transport'
import { fakeEntropy, virtualClock } from '../../src/platform/fake'
import { holderOnRows, holderRowKeyDbName, holderRowsDbName } from '../../harness/holder-rows'
import { LOOPBACK_PHRASES, loopbackDevice, type LoopbackDevice } from '../../harness/loopback'

const T0 = Date.parse('2026-12-24T10:00:00Z')
const ORPHAN = 'n0123456789abcdef'
const opener = () => holderOnRows({ keyRange: IDBKeyRange as unknown as typeof globalThis.IDBKeyRange })
const names = async (idb: globalThis.IDBFactory) => (await idb.databases()).map((d) => d.name!).sort()

const put = (idb: globalThis.IDBFactory, name: string) =>
  new Promise<void>((resolve, reject) => {
    const r = idb.open(name, 1)
    r.onupgradeneeded = () => r.result.createObjectStore('holder')
    r.onsuccess = () => {
      r.result.close()
      resolve()
    }
    r.onerror = () => reject(r.error)
  })

/** the same factory without `databases()`, as a browser that cannot list */
const unlisted = (idb: globalThis.IDBFactory) => ({ open: idb.open.bind(idb), deleteDatabase: idb.deleteDatabase.bind(idb), cmp: idb.cmp.bind(idb) }) as unknown as globalThis.IDBFactory

const base = () => ({ carrier: memoryCarrier(), clock: virtualClock(T0, 'UTC'), id: 'A', name: 'A', seed: 61 })
const reopen = (d: LoopbackDevice, idb: globalThis.IDBFactory, holderOpener?: HolderOpener) =>
  loopbackDevice({ ...base(), words: '', idb, existing: { device: d.device, entropyUsed: d.entropyUsed() }, ...(holderOpener ? { holderOpener } : {}) })

async function deleteIdentity(d: LoopbackDevice) {
  const del = d.port.runtime.delete
  expect((await del.quiesce()).ok).toBe(true)
  await del.deregister('skip')
  expect((await del.seal()).ok).toBe(true)
  expect((await del.close()).ok).toBe(true)
  expect((await del.wipe()).ok).toBe(true)
  return del.verify()
}

describe('the databases of a namespace on rows', () => {
  it.each([true, false])('deleting the identity removes the rows too and verifies clean (the browser lists its databases: %s)', async (lists) => {
    const idb = new IDBFactory() as unknown as globalThis.IDBFactory
    const seen = lists ? idb : unlisted(idb)
    const made = await loopbackDevice({ ...base(), words: LOOPBACK_PHRASES[0], idb: seen })
    await made.port.runtime.lock('user')
    const A = await reopen(made, seen, opener())
    expect(await names(idb)).toEqual([appDbName(A.ns), holderDbName(A.ns), holderRowsDbName(A.ns), holderRowKeyDbName(A.ns)].sort())
    const verdict = await deleteIdentity(A)
    expect(verdict).toEqual({ ok: true })
    // without a listing the verification probes each name, and the probe deletes what it made without waiting
    await expect.poll(() => names(idb)).toEqual([])
  })

  it('a namespace that has only a rows database is found and removed at boot; without the opener it is not known', async () => {
    const idb = new IDBFactory() as unknown as globalThis.IDBFactory
    const made = await loopbackDevice({ ...base(), words: LOOPBACK_PHRASES[0], idb })
    await made.port.runtime.lock('user')
    await put(idb, holderRowsDbName(ORPHAN))
    const plain = await reopen(made, idb)
    expect(await names(idb)).toContain(holderRowsDbName(ORPHAN))
    await plain.port.runtime.lock('user')
    const A = await reopen(plain, idb, opener())
    expect(await names(idb)).toEqual([appDbName(A.ns), holderDbName(A.ns), holderRowsDbName(A.ns), holderRowKeyDbName(A.ns)].sort())
    await A.port.runtime.lock('user')
  })
})

describe('what the host names', () => {
  const host = (holderOpener?: HolderOpener) => {
    const clock = virtualClock(T0, 'UTC')
    return rltpHolderHost({
      idb: new IDBFactory() as unknown as globalThis.IDBFactory,
      clock,
      entropy: fakeEntropy(1),
      transport: memoryCarrier().endpoint('A'),
      writer: { acquire: async () => ({ release: () => undefined, exclusive: false }) },
      publish: () => undefined,
      emit: () => undefined,
      onCurrent: () => undefined,
      ...(holderOpener ? { holderOpener } : {}),
    })
  }
  const foreign = ['wot-identity', 'wot-v3-rows', 'wot-v3-rows-', `x-wot-v3-rows-${ORPHAN}`, 'wot-v3-rowkey-', `x-wot-v3-rowkey-${ORPHAN}`, `wot-v3-other-${ORPHAN}`]

  it('with an opener: its databases after the host\'s own, each recognised', () => {
    const h = host(opener())
    expect(h.databaseNames(ORPHAN)).toEqual([holderDbName(ORPHAN), appDbName(ORPHAN), holderRowsDbName(ORPHAN), holderRowKeyDbName(ORPHAN)])
    for (const n of h.databaseNames(ORPHAN)) expect(h.namespaceOf(n), n).toBe(ORPHAN)
    for (const n of foreign) expect(h.namespaceOf(n), n).toBeNull()
  })

  it('without one: the two of the holder and the app, and no other', () => {
    const h = host()
    expect(h.databaseNames(ORPHAN)).toEqual([holderDbName(ORPHAN), appDbName(ORPHAN)])
    for (const n of h.databaseNames(ORPHAN)) expect(h.namespaceOf(n), n).toBe(ORPHAN)
    for (const n of [holderRowsDbName(ORPHAN), ...foreign]) expect(h.namespaceOf(n), n).toBeNull()
  })
})

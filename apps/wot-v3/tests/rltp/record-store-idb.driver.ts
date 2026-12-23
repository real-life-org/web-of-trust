// The driver of record-store-idb.ts for the library's contract suite, on any IndexedDB: fake-indexeddb
// under vitest (record-store-idb.test.ts), real Chromium in the browser run (e2e/record-store-idb). It
// offers every hook of the suite through the adapter's seams: the old port (today's one-value store on
// the same database), the ends of the next commit, a failing read, barriers before a transaction, and
// damage written into the database directly.
//
// How the suite's faults become real transactions: `abort after n` aborts the readwrite transaction
// before its n-th write; `full` issues a request that fails (ConstraintError: a request error, the
// transaction aborts with it; neither fake-indexeddb nor a test can make a real quota end); `failed`
// fails before the transaction; `unknown` closes the connection as the browser would (the store's close
// handler runs) before the first write (and aborts: nothing stands) or after the last (the transaction
// completes: everything stands).
import type { RecordStock } from '@real-life/trust-protocol/testing'
import type { Store } from '@real-life/trust-protocol'
import { idbRecordStore, type RecordStoreSeams } from '../../src/adapters/rltp/record-store-idb'
import { idbHolderStore } from '../../src/adapters/rltp/store-idb'
import { createSealer } from '../../src/adapters/rltp/sealed'

const dek = new Uint8Array(32).fill(9)
const sealerP = createSealer(dek)
let n = 0
export const LOCK = '{"lock":"wot-v3 record store test"}'

type Fault = { end: 'failed' } | { end: 'unknown'; written: boolean } | { end: 'abort'; after: number } | { end: 'full' }
type Hold = { reached: Promise<void>; release(): void }

/** a fresh stock on its own database: connections, the old port, and the driver's fault plans */
export async function stock(idb: IDBFactory, keyRange: typeof IDBKeyRange, name = `wot-v3-holder-rs-${Date.now().toString(36)}-${++n}`) {
  const sealer = await sealerP
  const faults: Fault[] = []
  let readFaults = 0
  const holds: Record<'read' | 'commit', Array<{ reach: () => void; released: Promise<void> }>> = { read: [], commit: [] }
  /** the plan of the commit now in its transaction */
  let plan: Fault | undefined
  const seams: RecordStoreSeams = {
    async beforeTransaction(point) {
      const hold = holds[point].shift()
      if (hold) {
        hold.reach()
        await hold.released
      }
      if (point === 'read' && readFaults > 0) {
        readFaults--
        throw new Error('injected: the read transaction failed')
      }
      if (point === 'commit') {
        plan = faults.shift()
        if (plan?.end === 'failed') throw new Error('injected: the commit failed before writing')
      }
    },
    atWrite(at) {
      const p = plan
      if (p === undefined) return
      if (p.end === 'abort' && (at.writes === p.after || (at.last && at.writes < p.after))) {
        plan = undefined
        at.tx.abort()
        return true
      }
      if (p.end === 'full' && at.writes === 0) {
        // a request that fails (stands for a write the disk refuses): the transaction aborts with it
        plan = undefined
        at.os.add('x', ['z', 'full'])
        at.os.add('x', ['z', 'full'])
        return true
      }
      if (p.end === 'unknown' && !p.written && at.writes === 0) {
        plan = undefined
        at.lose()
        at.tx.abort()
        return true
      }
      if (p.end === 'unknown' && p.written && at.last) {
        plan = undefined
        at.lose()
      }
    },
  }
  const connect = (s: RecordStoreSeams | undefined = seams) => idbRecordStore({ idb, keyRange, name, sealer, uuid: () => crypto.randomUUID(), seams: s })
  const oldPort = (): Store & { close(): void } => idbHolderStore({ idb, name, sealer, uuid: () => crypto.randomUUID(), seal: { sealed: false } })
  const raw = async <T>(fn: (os: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => {
    const d = await new Promise<IDBDatabase>((ok, no) => {
      const r = idb.open(name, 1)
      r.onupgradeneeded = () => r.result.createObjectStore('holder')
      r.onsuccess = () => ok(r.result)
      r.onerror = () => no(r.error)
    })
    const tx = d.transaction('holder', 'readwrite')
    const r = fn(tx.objectStore('holder'))
    let out: T | undefined
    if (r) r.onsuccess = () => (out = r.result)
    await new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok()
      tx.onabort = () => no(tx.error)
    })
    d.close()
    return out
  }
  const driver: RecordStock = {
    connect: () => connect(),
    oldPort,
    fail: (f) => void faults.push(f as Fault),
    failRead: () => void readFaults++,
    hold(point): Hold {
      let reach!: () => void, release!: () => void
      const reached = new Promise<void>((ok) => (reach = ok))
      const released = new Promise<void>((ok) => (release = ok))
      holds[point].push({ reach, released })
      return { reached, release }
    },
    async damage(what) {
      if (what === 'drop-lock') await raw((os) => os.delete('state'))
      else if (what === 'drop-head') await raw((os) => os.delete(['m', 'head']))
      else await raw((os) => os.put({ blob: { iv: new Uint8Array(12), ct: new Uint8Array(16) }, bytes: 1 }, ['r', 'stray']))
    },
  }
  return { idb, name, sealer, connect, oldPort, raw, driver, faults, seams }
}

/** the suite's harness over a test function: strict equality with a short message, large texts are
 *  never diffed (build rule 15) */
export const strictAssert = {
    equal: (a: unknown, b: unknown, m?: string) => {
      if (!Object.is(a, b)) throw new Error(`${m ?? 'equal'}: ${String(a).slice(0, 400)} !== ${String(b).slice(0, 400)}`)
    },
    ok: (v: unknown, m?: string) => {
      if (!v) throw new Error(m ?? 'ok')
    },
}

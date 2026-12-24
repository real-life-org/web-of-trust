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
import { idbRecordStore, LAYOUT, type RecordStoreSeams } from '../../src/adapters/rltp/record-store-idb'
import { decodePage, isLarge, isResting, pack, PAGE_FILL, PAGE_TARGET, ROW_ALONE, rowSize, WINDOW, type PageRow } from '../../src/adapters/rltp/record-pages'
import type { ClockPort } from '../../src/platform/ports'
import { idbHolderStore } from '../../src/adapters/rltp/store-idb'
import { createSealer, type SealedBlob } from '../../src/adapters/rltp/sealed'

const dek = new Uint8Array(32).fill(9)
const sealerP = createSealer(dek)
let n = 0
export const LOCK = '{"lock":"wot-v3 record store test"}'

/** the time of the machine: for the browser run, and where no test asks about time */
export const realClock: Pick<ClockPort, 'now' | 'setTimer'> = {
  now: () => Date.now(),
  setTimer(at, cb) {
    const t = setTimeout(cb, Math.max(0, at - Date.now()))
    return () => clearTimeout(t)
  },
}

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
  const connect = (s: RecordStoreSeams | undefined = seams, clock = realClock) => idbRecordStore({ idb, keyRange, name, sealer, uuid: () => crypto.randomUUID(), clock, seams: s })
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
      else await raw((os) => os.put({ blob: { iv: new Uint8Array(12), ct: new Uint8Array(16) }, n: 1, size: 1 }, ['p', '']))
    },
  }
  /** every record of the database, key and content: what an aborted or refused commit must leave as it was */
  const dump = async (): Promise<string> => {
    let recs: unknown[] = []
    const keys = await raw((os) => {
      const all = os.getAll()
      all.onsuccess = () => (recs = all.result)
      return os.getAllKeys()
    })
    return JSON.stringify([keys, recs], (_k, v: unknown) => (v instanceof Uint8Array ? Array.from(v, (x) => x.toString(16).padStart(2, '0')).join('') : v))
  }
  /** the pages as stored, opened here on their own (the layout, the seal and the additional data spelled out) */
  const pages = async (): Promise<StoredPage[]> => {
    const range = keyRange.bound(['p'], ['p', []])
    let recs: { blob: SealedBlob; n: number; size: number }[] = []
    const keys = (await raw((os) => {
      const all = os.getAll(range)
      all.onsuccess = () => (recs = all.result as typeof recs)
      return os.getAllKeys(range)
    })) as [string, string][]
    return Promise.all(
      recs.map(async (rec, i) => {
        const low = keys[i]![1]
        const high = keys[i + 1]?.[1] ?? null
        const bytes = await sealer.openBytes(`record-pages/1\u0000${name}\u0000page\u0000${low}`, rec.blob)
        return { low, high, n: rec.n, size: rec.size, rows: decodePage(bytes, { low, high, n: rec.n, size: rec.size }) }
      }),
    )
  }
  return { idb, name, sealer, connect, oldPort, raw, driver, faults, seams, dump, pages, layout: LAYOUT }
}

export interface StoredPage {
  readonly low: string
  readonly high: string | null
  readonly n: number
  readonly size: number
  readonly rows: readonly PageRow[]
}

/** What holds of the pages of a records stock after every commit (record-pages.ts, its head); throws with the
 *  first rule broken. The chain, the order and the clear counts are checked where the pages are read
 *  (`pages()`, decodePage). */
export function checkPages(pages: readonly StoredPage[]): void {
  const fail = (why: string): never => {
    throw new Error(`page rule: ${why}\n${pages.map((p) => `[${p.low || "''"}, ${p.high ?? 'end'}) ${p.n} rows ${p.size}`).join('\n').slice(0, 4000)}`)
  }
  if (pages[0]?.low !== '') fail('the first page is not at the start')
  for (const p of pages) {
    if (p.n === 0 && pages.length > 1) fail(`an empty page at ${p.low}`)
    if (p.n > 1 && p.size > PAGE_TARGET) fail(`a page over the target at ${p.low}`)
    if (p.n > 1 && p.rows.some((r) => rowSize(r) > ROW_ALONE)) fail(`a large row not alone at ${p.low}`)
  }
  for (let len = 2; len <= WINDOW; len++)
    for (let at = 0; at + len <= pages.length; at++) {
      const w = pages.slice(at, at + len)
      if (w.some(isLarge) || w.filter(isResting).length === 1) continue
      if (pack(w.flatMap((p) => p.rows), PAGE_FILL).length < len) fail(`${len} pages from ${w[0]!.low} fit into fewer`)
    }
  if (pages.length > pageBound(pages.flatMap((p) => p.rows))) fail(`${pages.length} pages, over the bound`)
}

/** the bound on the number of pages for these rows in order (record-pages.ts, its head) */
export function pageBound(rows: readonly PageRow[]): number {
  let bound = 0
  let size = 0
  let largest = 0
  let any = false
  const endRun = () => {
    // rows between 3 and 4 KiB may rest alone: the wider bound
    if (any) bound += largest > 3 * 1024 ? (4 * size) / (13 * 1024) + 4 : (WINDOW / (WINDOW - 1)) * (size / (PAGE_FILL - largest) + 1)
    size = largest = 0
    any = false
  }
  for (const r of rows) {
    const s = rowSize(r)
    if (s > ROW_ALONE) {
      endRun()
      bound++
    } else {
      any = true
      size += s
      largest = Math.max(largest, s)
    }
  }
  endRun()
  return Math.max(1, bound)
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

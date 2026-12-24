// The harness only (harness.html?measure=gestures&holder=rows): the holder of a session opened on the library's
// logical rows (`createLogicalHolderOn`, experimental, in its testing entry) over the IndexedDB adapter of the
// RecordStore port (record-store-idb.ts), instead of on the one value of store-idb.ts. The app has no way here:
// nothing in src/ imports the harness (check:boundaries), and scripts/check-build.mjs refuses a store build whose
// graph holds a harness module or the library's testing entry.
//
// The rows live in a database of their own (`holderRowsDbName`), not beside the one value: the adapter sees a
// database that holds the one value as `legacy`, and the library's test format writes into an empty record
// store only. A session whose rows database is empty converts first: it reads the one value of the same
// namespace through the one-value store (the library's `decodeState` migrates it to the current codec) and
// writes it as rows (`writeLogicalStockFrom`). That is a copy, not the move of an installation in place; the
// one value stays as it was. Unlike the one-value store, the record store has no generation seal: a commit
// under way when the session is sealed ends with the close of its connection.
//
// With a probe (perf.ts) the record store is counted as the one value is: `store.read` per call (readHead, get,
// a page of a scan), `store.commit` per commit with `store.commit.chars` (UTF-16 code units of the head and the
// values written, comparable with the one value's text), `store.commit.bytes` (UTF-8 bytes of the head, the lock,
// the keys and values written and the keys deleted, as the port measures), `store.commit.rows` (rows put or added) and `store.commit.dels`. A holder call
// refused as `store-capacity` is counted (`rows.capacity`) and marked with the library's message.

import { decodeState, InfraError, recordTextBytes, type Holder, type RecordChange, type RecordStore } from '@real-life/trust-protocol'
import { createLogicalHolderOn, writeLogicalStockFrom } from '@real-life/trust-protocol/testing'
import type { HolderOpening, HolderOpener } from '../src/adapters/rltp/session'
import { idbRecordStore } from '../src/adapters/rltp/record-store-idb'
import { idbHolderStore } from '../src/adapters/rltp/store-idb'
import { stockReport } from '../src/adapters/rltp/stock-report'
import { inSpan, mark, type PerfProbe } from '../src/adapters/rltp/perf'

/** the database of the rows of a namespace (beside `wot-v3-holder-<ns>`, never the same) */
export const holderRowsDbName = (ns: string) => `wot-v3-rows-${ns}`

/** what the conversion of the one value into rows did */
export interface RowsConversion {
  readonly codecBefore: number
  readonly codecAfter: number
  /** UTF-8 bytes of the JSON text of the state, as stored (one value) and after the migration */
  readonly bytesBefore: number
  readonly bytesAfter: number
  /** reading and opening the sealed one value, parsing it */
  readonly readMs: number
  /** the library's decodeState: validate, migrate, validate */
  readonly migrateMs: number
  /** writeLogicalStockFrom: decoded again, cut, sealed per row, written in paged commits */
  readonly writeMs: number
  readonly commits: number
  readonly rows: number
  /** UTF-8 bytes of its commits, as the port measures them (`changeSize`) */
  readonly bytes: number
  /** the stock report (stock-report.ts) of the state converted */
  readonly stock: readonly string[] | null
}

/** The size of a change: `bytes` as the library measures a commit against its limits (`recordCommitMeasure`, in no
 *  entry of the package: head, lock and progress, every key and value put or added, every key deleted); `chars`
 *  the head (or progress) and the values only. */
export const changeSize = (change: RecordChange) => {
  const c = change as { head?: string; lock?: string; progress?: string | null; put?: { key: string; value: string }[]; add?: { key: string; value: string }[]; del?: string[] }
  const rows = [...(c.put ?? []), ...(c.add ?? [])]
  const del = c.del ?? []
  const head = c.head ?? c.progress ?? ''
  let bytes = recordTextBytes(head) + recordTextBytes(c.lock ?? '')
  let chars = head.length
  for (const r of rows) {
    bytes += recordTextBytes(r.key) + recordTextBytes(r.value)
    chars += r.value.length
  }
  for (const key of del) bytes += recordTextBytes(key)
  return { rows: rows.length, dels: del.length, bytes, chars }
}

/** the record store, counted on the probe as the one-value store is */
function counted(records: RecordStore, perf: PerfProbe | undefined, owner: () => string): RecordStore {
  if (!perf) return records
  const read = <T>(what: string, fn: () => Promise<T>, detail: (r: T) => string): Promise<T> => {
    perf.count('store.read')
    perf.count(`store.read.${what}`)
    return inSpan(
      perf,
      'store.read',
      async () => {
        const r = await fn()
        mark(perf, 'store.read.result', () => detail(r))
        return r
      },
      owner,
    )
  }
  return {
    readHead: () => read('head', () => records.readHead(), (h) => `head: ${h.kind}`),
    get: (keys, version) => read('get', () => records.get(keys, version), (r) => `get: ${keys.length} keys${r.ok ? '' : ', conflict'}`),
    scan: (range, version) =>
      read(
        'scan',
        () => records.scan(range, version),
        (r) => {
          if (!r.ok) return 'scan: conflict'
          perf.count('store.read.rows', r.rows.length)
          return `scan: ${r.rows.length} rows${r.more ? ', more' : ''}`
        },
      ),
    commit(expected, change) {
      perf.count('store.commit')
      const size = changeSize(change)
      return inSpan(
        perf,
        'store.commit',
        async () => {
          const r = await records.commit(expected, change)
          if (r.ok) {
            perf.count('store.commit.chars', size.chars)
            perf.count('store.commit.bytes', size.bytes)
            perf.count('store.commit.rows', size.rows)
            perf.count('store.commit.dels', size.dels)
          }
          mark(perf, 'store.commit.result', () => (r.ok ? `${size.chars} chars written: ${size.rows} rows put, ${size.dels} deleted, ${size.bytes} bytes` : `${r.reason}, ${size.rows} rows not written`))
          return r
        },
        owner,
      )
    },
  }
}

/** every method of the holder: a refusal as `store-capacity` is counted and marked, then thrown as it was */
function capacityWatched(holder: Holder, perf: PerfProbe | undefined): Holder {
  if (!perf) return holder
  const note = (method: string, e: unknown) => {
    if (e instanceof InfraError && e.code === 'store-capacity') {
      perf.count('rows.capacity')
      mark(perf, 'rows.capacity', `${method}: ${e.message}`)
    }
  }
  // the holder is frozen (no Proxy may answer otherwise than it): a copy whose methods are wrapped
  const out: Record<string, unknown> = {}
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(holder))) {
    // a getter (closed) stays a getter of the holder
    if (d.get) {
      Object.defineProperty(out, key, { enumerable: true, get: () => (holder as unknown as Record<string, unknown>)[key] })
      continue
    }
    const v = d.value as unknown
    out[key] =
      typeof v !== 'function'
        ? v
        : (...args: unknown[]) => {
            let r: unknown
            try {
              r = (v as (...a: unknown[]) => unknown).apply(holder, args)
            } catch (e) {
              note(key, e)
              throw e
            }
            if (r instanceof Promise)
              return r.catch((e: unknown) => {
                note(key, e)
                throw e
              })
            return r
          }
  }
  return Object.freeze(out) as unknown as Holder
}

/** Converts the one value of `ns` into rows when the rows database is empty; null when it was not empty. */
async function convert(at: HolderOpening, records: RecordStore): Promise<RowsConversion | null> {
  const head = await records.readHead()
  if (head.kind !== 'empty') return null
  const t0 = performance.now()
  const one = idbHolderStore({ idb: at.idb, name: at.oneValueName, sealer: at.sealer, uuid: at.uuid, seal: { sealed: false } })
  let raw: unknown
  try {
    raw = (await one.read()).state
  } finally {
    one.close()
  }
  if (raw === null) throw new Error('holder rows: no one value to convert')
  const readMs = performance.now() - t0
  const te = new TextEncoder()
  const bytesBefore = te.encode(JSON.stringify(raw)).byteLength
  const t1 = performance.now()
  const state = decodeState(raw)
  const migrateMs = performance.now() - t1
  let rows = 0
  let bytes = 0
  const counting: RecordStore = {
    ...records,
    commit(expected, change) {
      const s = changeSize(change)
      rows += s.rows
      bytes += s.bytes
      return records.commit(expected, change)
    },
  }
  const t2 = performance.now()
  const { commits } = await writeLogicalStockFrom(counting, state)
  const writeMs = performance.now() - t2
  return {
    codecBefore: (raw as { codec: number }).codec,
    codecAfter: (state as unknown as { codec: number }).codec,
    bytesBefore,
    bytesAfter: te.encode(JSON.stringify(state)).byteLength,
    readMs,
    migrateMs,
    writeMs,
    commits,
    rows,
    bytes,
    stock: stockReport(state),
  }
}

/** The `holderOpener` of a session on rows. `keyRange`: IDBKeyRange of the factory the session writes to (the global one when absent);
 *  `onConversion`: what a conversion at an opening did. */
export function holderOnRows(o: { keyRange?: typeof IDBKeyRange; onConversion?(c: RowsConversion): void } = {}): HolderOpener {
  return async (at, ports, opts) => {
    const store = idbRecordStore({ idb: at.idb, keyRange: o.keyRange ?? globalThis.IDBKeyRange, name: holderRowsDbName(at.ns), sealer: at.sealer, uuid: at.uuid, clock: at.clock })
    try {
      const c = await convert(at, store)
      if (c) {
        mark(at.perf, 'rows.convert', () => `${c.rows} rows in ${c.commits} commits, ${c.bytes} bytes; codec ${c.codecBefore} → ${c.codecAfter}`)
        o.onConversion?.(c)
      }
      // one opening at a time per namespace (host.ts): the opening before this one has ended
      const holder = await createLogicalHolderOn(counted(store, at.perf, at.owner), ports, opts, { predecessorEnded: true })
      return { holder: capacityWatched(holder, at.perf), store }
    } catch (e) {
      store.close()
      throw e
    }
  }
}

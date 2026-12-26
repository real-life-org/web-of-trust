// The harness only (harness.html?measure=gestures&holder=rows): the holder of a session opened on the library's
// logical rows (`createLogicalHolderOn`, experimental, in its testing entry) over the IndexedDB adapter of the
// RecordStore port (record-store-idb.ts), instead of on the one value of store-idb.ts. The app has no way here:
// nothing in src/ imports the harness (check:boundaries), and scripts/check-build.mjs refuses a store build whose
// graph holds a harness module or the library's testing entry.
//
// The rows live in a database of their own (`holderRowsDbName`), their row key in another (`holderRowKeyDbName`), not beside the one value: the adapter sees a
// database that holds the one value as `legacy`, and the library's test format writes into an empty record
// store only. A session whose rows database is empty, or holds a conversion that never finished (its head says so,
// `FILLING`, until the last commit), converts first: the unfinished rows are cleared, and it reads the one value of the same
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

import { createHolder, decodeState, InfraError, recordTextBytes, type Holder, type RecordChange, type RecordStore } from '@real-life/trust-protocol'
import { createLogicalHolderOn, writeLogicalStockFrom } from '@real-life/trust-protocol/testing'
import { HOLDER_CODEC } from '../src/adapters/rltp'
import type { HolderOpening, HolderOpener } from '../src/adapters/rltp/session'
import { idbRecordStore, type RecordStoreSeams } from '../src/adapters/rltp/record-store-idb'
import { idbHolderStore } from '../src/adapters/rltp/store-idb'
import { stockReport } from '../src/adapters/rltp/stock-report'
import { done, openDb, req } from '../src/adapters/rltp/idb'
import { inSpan, mark, type PerfProbe } from '../src/adapters/rltp/perf'

/** the database of the rows of a namespace (beside `wot-v3-holder-<ns>`, never the same) */
export const holderRowsDbName = (ns: string) => `wot-v3-rows-${ns}`

/** the database of the row key of a namespace: the library derives the key of every row from it, and refuses a stock
 *  under another one (`store-row-key`) */
export const holderRowKeyDbName = (ns: string) => `wot-v3-rowkey-${ns}`
const KEY_OS = 'key'
const KEY_AT = 'row'

/** The row key of a namespace, made at its first opening and kept as a `CryptoKey` that cannot be extracted (the
 *  database keeps the key object, never its bytes). One transaction reads the key that stands and writes this
 *  opening's only where none does, so two openings that overlap end with the same key. */
async function rowKeyOf(idb: IDBFactory, ns: string): Promise<CryptoKey> {
  const mine = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'])
  const db = await openDb(idb, holderRowKeyDbName(ns), [KEY_OS])
  try {
    const tx = db.transaction(KEY_OS, 'readwrite', { durability: 'strict' })
    const ended = done(tx)
    ended.catch(() => undefined)
    const os = tx.objectStore(KEY_OS)
    const stands = (await req(os.get(KEY_AT))) as CryptoKey | undefined
    if (stands === undefined) os.put(mine, KEY_AT)
    await ended
    return stands ?? mine
  } finally {
    db.close()
  }
}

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

/** The head of a stock the library's `writeLogicalStockFrom` has not finished (rows-logical.ts LOGICAL_FILLING, in
 *  no entry of the package): no reader opens it, and the writer goes on with none, it only writes an empty store. */
const FILLING = '{"format":"test-logical-4-filling"}'

/** the object store of a record store and the key of its head, whose `version` is its token (record-store-idb.ts, Layout) */
const OS = 'holder'
const HEAD = ['m', 'head']

/** Empties the record store of an unfinished conversion, while it is still at `version`; false: it is not any more,
 *  and nothing was changed. One transaction checks and clears, so it needs no other connection to be closed: the
 *  conversion of another opening that has gone on since, or is complete, is never touched, and one that would go on
 *  after it finds its token gone and ends with a conflict. Not `deleteDatabase`: that one waits for every other
 *  connection, cannot be taken back, and then deletes whatever stands by the time they have closed. */
async function clearUnfinished(idb: IDBFactory, name: string, version: string): Promise<boolean> {
  const db = await openDb(idb, name, [OS])
  try {
    const tx = db.transaction(OS, 'readwrite', { durability: 'strict' })
    const ended = done(tx)
    // a failed read aborts the transaction, which is what is told
    ended.catch(() => undefined)
    const os = tx.objectStore(OS)
    const head = (await req(os.get(HEAD))) as { version?: unknown } | undefined
    const same = head?.version === version
    if (same) os.clear()
    await ended
    return same
  } finally {
    db.close()
  }
}

/** Whether the rows database needs the conversion: it is empty, or a conversion of it never finished (a failed
 *  commit, a page that ended, or one another opening is still at). A complete stock has another head, whatever was
 *  written to it since. */
async function rowsState(records: RecordStore): Promise<{ is: 'empty' | 'complete' } | { is: 'unfinished'; version: string }> {
  const head = await records.readHead()
  if (head.kind === 'empty') return { is: 'empty' }
  return head.kind === 'records' && head.head === FILLING ? { is: 'unfinished', version: head.version } : { is: 'complete' }
}

/** the state of the one value of the namespace, which no conversion changes */
async function readOneValue(at: HolderOpening): Promise<unknown> {
  const one = idbHolderStore({ idb: at.idb, name: at.oneValueName, sealer: at.sealer, uuid: at.uuid, seal: { sealed: false } })
  try {
    const { state } = await one.read()
    if (state === null) throw new Error('holder rows: no one value to convert')
    return state
  } finally {
    one.close()
  }
}

/** Writes the one value of the namespace as rows into the record store, which must be empty. */
async function convert(at: HolderOpening, records: RecordStore, rowKey: CryptoKey): Promise<RowsConversion> {
  const t0 = performance.now()
  const raw = await readOneValue(at)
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
  const { commits } = await writeLogicalStockFrom(counting, state, { rowKey })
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
 *  `onConversion`: what a conversion at an opening did; only for tests `seams`, faults of the record store, and
 *  `beforeClear`, which holds an opening that has seen an unfinished conversion and not yet acted on it. */
export function holderOnRows(o: { keyRange?: typeof IDBKeyRange; onConversion?(c: RowsConversion): void; seams?: RecordStoreSeams; beforeClear?(): Promise<void> } = {}): HolderOpener {
  return {
    databaseNames: (ns) => [holderRowsDbName(ns), holderRowKeyDbName(ns)],
    namespaceOf: (name) => /^wot-v3-(?:rows|rowkey)-(.+)$/.exec(name)?.[1] ?? null,
    async open(at, ports, opts) {
      const name = holderRowsDbName(at.ns)
      const store = idbRecordStore({ idb: at.idb, keyRange: o.keyRange ?? globalThis.IDBKeyRange, name, sealer: at.sealer, uuid: at.uuid, clock: at.clock, ...(o.seams ? { seams: o.seams } : {}) })
      try {
        const rowKey = await rowKeyOf(at.idb, at.ns)
        let found = await rowsState(store)
        let cleared = false
        // looked at again after every attempt: each one that clears nothing has another writer's commit behind it
        while (found.is === 'unfinished') {
          await o.beforeClear?.()
          if (await clearUnfinished(at.idb, name, found.version)) cleared = true
          found = await rowsState(store)
        }
        if (found.is === 'empty') {
          const c = await convert(at, store, rowKey)
          mark(at.perf, 'rows.convert', () => `${c.rows} rows in ${c.commits} commits, ${c.bytes} bytes; codec ${c.codecBefore} → ${c.codecAfter}${cleared ? '; an unfinished conversion was cleared before' : ''}`)
          o.onConversion?.(c)
        }
        // one opening at a time per namespace (host.ts): the opening before this one has ended
        const holder = await createLogicalHolderOn(counted(store, at.perf, at.owner), ports, opts, { rowKey, predecessorEnded: true })
        return { holder: capacityWatched(holder, at.perf), store }
      } catch (e) {
        store.close()
        throw e
      }
    },
  }
}

/** The `holderOpener` of a session on the one value, as the app's, that first migrates and stores a state of an older
 *  holder codec. The library migrates such a state in memory at every opening and stores it with the next act only,
 *  so an opening that acts on nothing leaves it as it was and the next one migrates again. The gesture measurement
 *  opens A with this before the opening it measures; on rows the conversion does the same. */
export function holderMigrated(): HolderOpener {
  return {
    // none beside the session's own two
    databaseNames: () => [],
    namespaceOf: () => null,
    async open(at, ports, opts) {
      const store = idbHolderStore({ idb: at.idb, name: at.oneValueName, sealer: at.sealer, uuid: at.uuid, seal: { sealed: false } })
      try {
        const { version, state } = await store.read()
        if (state !== null && (state as { codec?: unknown }).codec !== HOLDER_CODEC) {
          const r = await store.commit(version, decodeState(state))
          if (!r.ok) throw new Error(`holder: the migrated one value was not stored (${r.reason})`)
        }
        return { holder: await createHolder({ store, ...ports }, opts), store }
      } catch (e) {
        store.close()
        throw e
      }
    },
  }
}

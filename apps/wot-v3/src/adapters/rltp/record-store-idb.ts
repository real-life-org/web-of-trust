// The library's RecordStore port (record-store.ts in @real-life/trust-protocol, experimental) over
// IndexedDB. Nothing in the app uses it yet; the holder still runs on the one value of store-idb.ts.
//
// Layout. No new database version and no new object store: everything lives in the object store
// `holder` of the holder database, beside the one value under the string key 'state' (store-idb.ts).
// Array keys sort after every string key, so the rows never mix with the old value:
//
//   'state'          { version, blob, lock? }   the old one-value row. While the stock is legacy it is
//                                                the old port's value; `create` and `activate` replace
//                                                it by the lock text, sealed as the old store seals,
//                                                with the mark `lock: true` that older readers ignore
//   ['m', 'head']    { version, blob }           the head text; `version` is the records token
//   ['m', 'move']    { meta, blob | null }       `meta` is the move's own part of the legacy token,
//                                                kept after a discard(null) so the token never returns;
//                                                `blob` the progress text while a move is prepared
//   ['r', <key>]     { blob, bytes }             one row; `bytes` the UTF-8 length of its value
//
// Tokens: records `version` (a fresh UUID per commit); legacy and moving `<old version>+<meta>`
// (`o` for a meta never written), so a write through the old port and every stage or discard each
// give a token the stock never had. The state of a stock and its token are decided by one function
// (`stateOf`), used by every read and every commit.
//
// Sealing. Every text is stored only sealed under the DEK (sealed.ts), bound to what it is: a row to
// the database name, the format and its full key; the head to its token; the progress to its meta.
// The lock is sealed as the old store seals its value (AAD = database name), so an older reader opens
// it. A row, head or progress that does not open fails the call with `damaged`; it is never left out.
// The old value is opened only by readHead (it can be megabytes); get and scan open the head or the
// progress beside their rows. Texts are sealed with a one-character prefix, because the sealer's
// TextDecoder drops a leading U+FEFF that a value must keep.
//
// One transaction per call. A read takes the head records and its rows in one readonly transaction
// (with `version`, the token read there is compared there); rows are read by key range, a scan by
// getAll/getAllKeys in chunks of 100 rows that stops at the limit or at 4 MiB, never the whole store.
// A commit seals everything first (WebCrypto cannot run inside a transaction), reads in a readonly transaction what it stands on and
// opens it, then in one readwrite transaction with `durability: 'strict'` reads the head records
// again, checks state, token, kind and adds there, and writes. Its outcome is decided from the
// transaction's events by `commitOutcome` (table at the function). Before an `unknown` answer the
// attempt may still be running; IndexedDB itself orders every later transaction on `holder`, from any
// connection, after it, so no later read or commit overtakes it.
//
// Connections, closing and GC follow store-idb.ts: the database is opened lazily with version 1; a
// connection the browser closes retires the store (every later call rejects `failed`); a versionchange
// is not answered; on close the `onclose` handler is taken off before `close()`, so the handler does
// not keep the store reachable from the database.

import {
  RECORD_LIMITS,
  RecordStoreError,
  recordCommitRequest,
  recordGetRequest,
  recordKindFits,
  recordScanRequest,
  recordTextBytes,
  type RecordChange,
  type RecordCommitRequest,
  type RecordCommitResult,
  type RecordGetResult,
  type RecordHead,
  type RecordKey,
  type RecordRow,
  type RecordScanRange,
  type RecordScanResult,
  type RecordStore,
} from '@real-life/trust-protocol'
import { openDb, req } from './idb'
import type { SealedBlob, Sealer } from './sealed'

const OS = 'holder'
const OLD = 'state'
const HEAD = ['m', 'head']
const MOVE = ['m', 'move']
const rowKey = (key: RecordKey): [string, string] => ['r', key]
/** every row key: ['r'] sorts before ['r', <any string>], ['r', []] after it */
const allRows = (K: typeof IDBKeyRange): IDBKeyRange => K.bound(['r'], ['r', []], false, true)
/** rows a scan reads per getAll/getAllKeys pair */
const SCAN_CHUNK = 100

interface OldRec {
  readonly version: string
  readonly blob: SealedBlob
  readonly lock?: true
}
interface HeadRec {
  readonly version: string
  readonly blob: SealedBlob
}
interface MoveRec {
  readonly meta: string
  readonly blob: SealedBlob | null
}
interface RowRec {
  readonly blob: SealedBlob
  readonly bytes: number
}

/** What a transaction reads before anything else: the records that make the head. */
interface Frame {
  readonly old: OldRec | undefined
  readonly head: HeadRec | undefined
  readonly move: MoveRec | undefined
  /** whether any row stands */
  readonly rows: boolean
}

type StockState = { readonly kind: RecordHead['kind']; readonly token: string | null } | { readonly damaged: string }

/** The state of a stock and its token: the one place that decides them (reads and commits). */
export function stateOf(f: Frame): StockState {
  const { old, head, move } = f
  const moving = move !== undefined && move.blob !== null
  if (head !== undefined) {
    if (old === undefined || old.lock !== true) return { damaged: 'a head without the lock' }
    if (moving) return { damaged: 'a head beside a move in progress' }
    return { kind: 'records', token: head.version }
  }
  if (old?.lock === true) return { damaged: 'the lock without a head' }
  if (moving) {
    if (old === undefined) return { damaged: 'a move without the legacy value' }
    return { kind: 'moving', token: legacyToken(old, move) }
  }
  if (f.rows) return { damaged: 'rows without a head, a lock or a move' }
  if (old !== undefined) return { kind: 'legacy', token: legacyToken(old, move) }
  return { kind: 'empty', token: null }
}

const legacyToken = (old: OldRec, move: MoveRec | undefined): string => `${old.version}+${move?.meta ?? 'o'}`

/** a sealed record's IV as text: it names one sealing (a fresh random IV each) */
const ivHex = (b: SealedBlob): string => Array.from(b.iv, (x) => x.toString(16).padStart(2, '0')).join('')

const damaged = (why: string, cause?: unknown): RecordStoreError =>
  new RecordStoreError('damaged', `record store: the stock is damaged: ${why}`, cause === undefined ? undefined : { cause })

function readFrame(os: IDBObjectStore, K: typeof IDBKeyRange): Promise<Frame> {
  return Promise.all([req(os.get(OLD)), req(os.get(HEAD)), req(os.get(MOVE)), req(os.getKey(allRows(K)))]).then(([old, head, move, first]) => ({
    old: old as OldRec | undefined,
    head: head as HeadRec | undefined,
    move: move as MoveRec | undefined,
    rows: first !== undefined,
  }))
}

// ---------------------------------------------------------------------------------------------------
// The outcome of a commit.

/** What a commit's readwrite transaction showed, in the order it was seen. */
export interface CommitObservation {
  /** the first end seen: the transaction's `complete` or `abort`; `closed`: the connection's close
   *  event; `frozen`: the page froze; `lost`: a write threw synchronously and the transaction could
   *  not be aborted any more */
  end: 'complete' | 'abort' | 'closed' | 'frozen' | 'lost'
  /** the name of the transaction's error at `abort` (null: none, as after `abort()`) */
  txError: string | null
  /** the name of the first request error (a request's `error` event), if any */
  requestError: string | null
  /** how many of the commit's write requests succeeded before the end */
  accepted: number
}

export type CommitOutcome = 'ok' | 'failed' | 'unknown'

/**
 * The one decision of a commit's end, from its first observed end only:
 *
 *   end        detail                                                     outcome
 *   complete   (any)                                                      ok
 *   abort      QuotaExceededError on the transaction, no request error,   unknown  (quota at commit)
 *              at least one request accepted
 *   abort      anything else: an abort the adapter or a fault asked for,  failed   (IndexedDB rolls an
 *              a request error, an abort before any request was accepted           aborted transaction
 *                                                                                  back as a whole)
 *   closed     the connection closed before complete or abort was seen    unknown
 *   frozen     the page froze before complete or abort was seen           unknown
 *   lost       a write threw and the transaction could not be aborted     unknown
 *
 * `complete` is the only success. Nothing here waits for a second event: what came first decides.
 */
export function commitOutcome(o: CommitObservation): CommitOutcome {
  switch (o.end) {
    case 'complete':
      return 'ok'
    case 'abort':
      if (o.txError === 'QuotaExceededError' && o.requestError === null && o.accepted > 0) return 'unknown'
      return 'failed'
    case 'closed':
    case 'frozen':
    case 'lost':
      return 'unknown'
  }
}

// ---------------------------------------------------------------------------------------------------
// Seams for tests: what a database does on its own, injected at the points it would happen.

/** A commit at one of its writes, for a fault plan. */
export interface CommitAt {
  readonly tx: IDBTransaction
  readonly os: IDBObjectStore
  /** writes issued so far (head, lock, progress, then put, add, del in that order) */
  readonly writes: number
  /** whether every write has been issued */
  readonly last: boolean
  /** as if the browser closed the connection now (its close handler runs) */
  lose(): void
}

export interface RecordStoreSeams {
  /** before a call's transaction (`read`: readHead, get, scan; `commit`: the readwrite transaction);
   *  a throw fails the call, a promise holds it */
  beforeTransaction?(point: 'read' | 'commit'): void | Promise<void>
  /** before each write of a commit and once after the last; `true`: the hook ended the transaction
   *  (aborted it), issue nothing more */
  atWrite?(at: CommitAt): boolean | void
}

export interface IdbRecordStore extends RecordStore {
  close(): void
}

/** `idb` and `keyRange` the factory and its key ranges (the browser's, or fake-indexeddb's in tests);
 *  `name` the holder database (the same as store-idb.ts's); `sealer` the DEK's sealer; `uuid` fresh
 *  tokens; `seams` only for tests. */
export function idbRecordStore(opts: { idb: IDBFactory; keyRange: typeof IDBKeyRange; name: string; sealer: Sealer; uuid: () => string; seams?: RecordStoreSeams }): IdbRecordStore {
  const { name, sealer, seams, keyRange: K } = opts
  const sealPrefix = 'v'
  const aad = (what: string, id: string): string => `record-store/1\u0000${name}\u0000${what}\u0000${id}`
  const seal = (what: string, id: string, text: string): Promise<SealedBlob> => sealer.sealText(aad(what, id), sealPrefix + text)
  const open = async (what: string, id: string, blob: SealedBlob): Promise<string> => {
    let text: string
    try {
      text = await sealer.openText(aad(what, id), blob)
    } catch (e) {
      throw damaged(what === 'row' ? `the row ${id} does not open` : `the ${what} does not open`, e)
    }
    if (!text.startsWith(sealPrefix)) throw damaged(`the ${what} has no format mark`)
    return text.slice(sealPrefix.length)
  }

  let db: Promise<IDBDatabase> | null = null
  let closed = false
  /** in-flight commits learn here that the connection closed */
  const onLost = new Set<() => void>()
  const retire = () => {
    if (closed) return
    closed = true
    for (const f of [...onLost]) f()
    void db
      ?.then((d) => {
        d.onclose = null
        d.close()
      })
      .catch(() => undefined)
    db = null
  }
  const ensureOpen = () => {
    if (closed) throw new RecordStoreError('failed', 'record store: the connection is closed')
  }
  const connection = (): Promise<IDBDatabase> => {
    ensureOpen()
    return (db ??= openDb(opts.idb, name, [OS]).then((d) => {
      // the browser closed the connection: the store retires; in-flight commits end unknown
      d.onclose = () => retire()
      return d
    }))
  }

  /** frame and rows in one readonly transaction; an IndexedDB error is `failed` */
  const readTx = async <T>(point: 'read' | 'pre', fetch: (os: IDBObjectStore, st: Exclude<StockState, { damaged: string }>) => Promise<T>): Promise<{ f: Frame; got: T }> => {
    let out: { f: Frame; st: StockState; got: T | null }
    try {
      if (point === 'read') await seams?.beforeTransaction?.('read')
      ensureOpen()
      const d = await connection()
      const os = d.transaction(OS, 'readonly').objectStore(OS)
      const f = await readFrame(os, K)
      const st = stateOf(f)
      out = { f, st, got: 'damaged' in st ? null : await fetch(os, st) }
    } catch (e) {
      if (e instanceof RecordStoreError) throw e
      throw new RecordStoreError('failed', 'record store: the read failed', { cause: e })
    }
    if ('damaged' in out.st) throw damaged(out.st.damaged)
    return { f: out.f, got: out.got as T }
  }
  /** opens what a frame holds sealed: head, progress, and with `old` the legacy value */
  const openFrame = async (f: Frame, old: boolean): Promise<{ head: string | null; progress: string | null; state: unknown }> => {
    const [head, progress, state] = await Promise.all([
      f.head ? open('head', f.head.version, f.head.blob) : null,
      f.move?.blob ? open('progress', f.move.meta, f.move.blob) : null,
      old && f.old && f.old.lock !== true ? openOld(f.old) : null,
    ])
    return { head, progress, state }
  }
  const openOld = async (o: OldRec): Promise<unknown> => {
    try {
      // its own parse each time: the state handed out is a copy
      return JSON.parse(await sealer.openText(name, o.blob)) as unknown
    } catch (e) {
      throw damaged('the legacy value does not open', e)
    }
  }
  const openRows = (recs: ReadonlyArray<readonly [RecordKey, RowRec]>): Promise<RecordRow[]> =>
    Promise.all(recs.map(async ([key, rec]) => ({ key, value: await open('row', key, rec.blob) })))

  const readHead = async (): Promise<RecordHead> => {
    ensureOpen()
    const { f } = await readTx('read', async () => undefined)
    const st = stateOf(f) as { kind: RecordHead['kind']; token: string }
    const opened = await openFrame(f, true)
    switch (st.kind) {
      case 'empty':
        return { kind: 'empty' }
      case 'records':
        return { kind: 'records', version: st.token, head: opened.head as string }
      case 'legacy':
        return { kind: 'legacy', version: st.token, state: opened.state }
      case 'moving':
        return { kind: 'moving', version: st.token, state: opened.state, progress: opened.progress as string }
    }
  }

  const get = async (keys: RecordKey[], version?: string): Promise<RecordGetResult> => {
    ensureOpen()
    const r = recordGetRequest(keys, version)
    const { f, got } = await readTx('read', async (os, st) => {
      if (r.version !== undefined && st.token !== r.version) return null
      const recs = await Promise.all(r.keys.map((k) => req(os.get(rowKey(k))) as Promise<RowRec | undefined>))
      return r.keys.flatMap((k, i) => {
        const rec = recs[i]
        return rec === undefined ? [] : [[k, rec] as const]
      })
    })
    await openFrame(f, false)
    if (got === null) return { ok: false, reason: 'conflict' }
    return { ok: true, rows: await openRows(got) }
  }

  const scan = async (range: RecordScanRange, version?: string): Promise<RecordScanResult> => {
    ensureOpen()
    const { range: q, version: v } = recordScanRequest(range, version)
    const { f, got } = await readTx('read', async (os, st) => {
      if (v !== undefined && st.token !== v) return null
      const recs: Array<readonly [RecordKey, RowRec]> = []
      let bytes = 0
      let more = false
      // chunks by getAll and getAllKeys: one request pair per chunk, not one cursor step per row. A chunk asks
      // one row more than the page still lacks, so a full page knows whether more stand; the page stops at
      // its limit or before the row that would take it over pageBytes (the first row always). A chunk reads
      // at most SCAN_CHUNK + 1 values beyond what the page keeps
      let rest = scanRange(q, K)
      while (rest !== null && !more) {
        const want = Math.min(SCAN_CHUNK, q.limit - recs.length) + 1
        const [vals, ks] = await Promise.all([req(os.getAll(rest, want)) as Promise<RowRec[]>, req(os.getAllKeys(rest, want))])
        for (const [i, rec] of vals.entries()) {
          const key = (ks[i] as [string, string])[1]
          const size = key.length + rec.bytes
          if (recs.length === q.limit || (recs.length > 0 && bytes + size > RECORD_LIMITS.pageBytes)) {
            more = true
            break
          }
          recs.push([key, rec])
          bytes += size
        }
        if (vals.length < want) break
        rest = scanRange({ ...q, after: (recs[recs.length - 1] as readonly [RecordKey, RowRec])[0] }, K)
      }
      return { recs, more }
    })
    await openFrame(f, false)
    if (got === null) return { ok: false, reason: 'conflict' }
    return { ok: true, rows: await openRows(got.recs), more: got.more }
  }

  type Ids = { readonly version: string; readonly lock: string; readonly meta: string }
  type Blobs = { readonly head: SealedBlob | null; readonly lock: SealedBlob | null; readonly progress: SealedBlob | null; readonly rows: ReadonlyMap<RecordKey, RowRec> }
  /** sealed records seen before the transaction, by IV: whether each opened */
  type Seen = ReadonlyMap<string, boolean>

  const commit = async (expected: string | null, change: RecordChange): Promise<RecordCommitResult> => {
    ensureOpen()
    // copied and checked before the first wait
    const q = recordCommitRequest(expected, change)
    const ids: Ids = { version: opts.uuid(), lock: opts.uuid(), meta: opts.uuid() }
    try {
      const [blobs, seen] = await Promise.all([sealAll(q, ids), standing()])
      await seams?.beforeTransaction?.('commit')
      ensureOpen()
      const d = await connection()
      return await transact(d, q, ids, blobs, seen)
    } catch (e) {
      if (e instanceof RecordStoreError || e instanceof TypeError) throw e
      // nothing was written: sealing, opening the database or the transaction itself failed first
      throw new RecordStoreError('failed', 'record store: the commit failed before its transaction', { cause: e })
    }
  }

  const sealAll = async (q: RecordCommitRequest, ids: Ids): Promise<Blobs> => {
    const rows = new Map<RecordKey, RowRec>()
    const [head, lock, progress] = await Promise.all([
      q.head === null ? null : seal('head', ids.version, q.head),
      q.lock === null ? null : sealer.sealText(name, q.lock),
      q.progress === null ? null : seal('progress', ids.meta, q.progress),
      ...[...q.put, ...q.add].map(async (r) => {
        rows.set(r.key, { blob: await seal('row', r.key, r.value), bytes: recordTextBytes(r.value) })
      }),
    ])
    return { head, lock, progress, rows }
  }

  /** what a commit stands on, opened before its transaction: whether the head and the progress open.
   *  It decides nothing: a failure here leaves the decision to the transaction */
  const standing = async (): Promise<Seen> => {
    const seen = new Map<string, boolean>()
    let f: Frame
    try {
      f = (await readTx('pre', async () => undefined)).f
    } catch {
      return seen
    }
    const check = async (what: string, id: string, blob: SealedBlob) => {
      try {
        await open(what, id, blob)
        seen.set(ivHex(blob), true)
      } catch {
        seen.set(ivHex(blob), false)
      }
    }
    await Promise.all([f.head ? check('head', f.head.version, f.head.blob) : null, f.move?.blob ? check('progress', f.move.meta, f.move.blob) : null])
    return seen
  }

  const transact = (d: IDBDatabase, q: RecordCommitRequest, ids: Ids, blobs: Blobs, seen: Seen): Promise<RecordCommitResult> =>
    new Promise<RecordCommitResult>((resolve, reject) => {
      const tx = d.transaction(OS, 'readwrite', { durability: 'strict' })
      const os = tx.objectStore(OS)
      const o: { end: CommitObservation['end'] | null; txError: string | null; requestError: string | null; accepted: number } = { end: null, txError: null, requestError: null, accepted: 0 }
      /** an answer decided inside the transaction before any write (conflict, exists, a refusal) */
      let early: { result: RecordCommitResult } | { error: unknown } | null = null
      let version = ''
      const unhook: Array<() => void> = []
      const settle = (end: CommitObservation['end']) => {
        if (o.end !== null) return
        o.end = end
        for (const f of unhook) f()
        if (early !== null) {
          // nothing was written: the transaction was ended before its first write
          if ('result' in early) resolve(early.result)
          else reject(early.error)
          return
        }
        const outcome = commitOutcome({ ...o, end })
        if (outcome === 'ok') resolve({ ok: true, version })
        else if (outcome === 'failed') reject(new RecordStoreError('failed', `record store: the transaction aborted (${o.requestError ?? o.txError ?? 'aborted'})`, { cause: tx.error }))
        else reject(new RecordStoreError('unknown', `record store: the end of the commit is not known (${end})`))
      }
      tx.oncomplete = () => settle('complete')
      tx.onabort = () => {
        o.txError = tx.error?.name ?? null
        settle('abort')
      }
      // a request's own error; the AbortError every pending request gets once the transaction aborts is
      // a consequence, not a cause
      tx.addEventListener('error', (e) => {
        const target = e.target as IDBRequest | IDBTransaction | null
        const name = target !== null && target !== tx ? (target.error?.name ?? 'Error') : null
        if (name !== null && name !== 'AbortError' && o.requestError === null) o.requestError = name
      })
      const closedUnder = () => settle('closed')
      onLost.add(closedUnder)
      unhook.push(() => onLost.delete(closedUnder))
      const doc = (globalThis as { document?: Document }).document
      if (doc) {
        const frozen = () => settle('frozen')
        doc.addEventListener('freeze', frozen)
        unhook.push(() => doc.removeEventListener('freeze', frozen))
      }
      /** ends the transaction: its abort event settles; where it cannot be aborted any more, its end is
       *  not known (unless an early answer stands: then nothing was written) */
      const end = () => {
        try {
          tx.abort()
        } catch {
          settle('lost')
        }
      }
      const answer = (a: { result: RecordCommitResult } | { error: unknown }) => {
        early = a
        end()
      }
      void (async () => {
        let f: Frame
        let taken: unknown[]
        let left = 0
        try {
          f = await readFrame(os, K)
          const st = stateOf(f)
          if ('damaged' in st) return answer({ error: damaged(st.damaged) })
          const sealedOn = [f.head?.blob, f.move?.blob ?? undefined].flatMap((b) => (b === undefined ? [] : [seen.get(ivHex(b))]))
          if (sealedOn.includes(false)) return answer({ error: damaged('a head or progress that does not open') })
          if (q.expected !== st.token) return answer({ result: { ok: false, reason: 'conflict' } })
          // at the expected token the records are those seen before: one not seen was replaced in place
          if (sealedOn.includes(undefined)) return answer({ error: damaged('a head or progress replaced under its token') })
          if (!recordKindFits(q.kind, st.kind)) return answer({ error: new TypeError(`record store: a ${q.kind} does not fit a ${st.kind} stock`) })
          taken = await Promise.all(q.add.map((r) => req(os.getKey(rowKey(r.key)))))
          if (q.kind === 'discard' && q.progress === null) {
            const [all, gone] = await Promise.all([req(os.count(allRows(K))), Promise.all(q.del.map((k) => req(os.getKey(rowKey(k)))))])
            left = all - gone.filter((k) => k !== undefined).length
          }
        } catch {
          // a read request failed: the transaction aborts on its own (an error event aborts it)
          return end()
        }
        const hit = q.add.findIndex((_, i) => taken[i] !== undefined)
        if (hit >= 0) return answer({ result: { ok: false, reason: 'exists', key: (q.add[hit] as RecordRow).key } })
        if (left > 0) return answer({ error: new TypeError(`record store: a discard that ends the move leaves no row (${left} would remain)`) })
        version = q.kind === 'write' || q.kind === 'create' || q.kind === 'activate' ? ids.version : legacyToken(f.old as OldRec, { meta: ids.meta, blob: null })
        writeAll(tx, os, q, ids, blobs, o, end)
      })()
    })

  /** the writes of a commit in order; a write that throws ends the transaction */
  const writeAll = (tx: IDBTransaction, os: IDBObjectStore, q: RecordCommitRequest, ids: Ids, b: Blobs, o: { accepted: number }, end: () => void) => {
    const writes: Array<() => IDBRequest> = []
    if (b.head !== null) writes.push(() => os.put({ version: ids.version, blob: b.head } as HeadRec, HEAD))
    if (b.lock !== null) writes.push(() => os.put({ version: ids.lock, blob: b.lock, lock: true } as OldRec, OLD))
    if (q.kind === 'create' || q.kind === 'activate') writes.push(() => os.delete(MOVE))
    if (q.kind === 'stage' || q.kind === 'discard') writes.push(() => os.put({ meta: ids.meta, blob: b.progress } satisfies MoveRec, MOVE))
    for (const r of q.put) writes.push(() => os.put(b.rows.get(r.key), rowKey(r.key)))
    for (const r of q.add) writes.push(() => os.add(b.rows.get(r.key), rowKey(r.key)))
    for (const k of q.del) writes.push(() => os.delete(rowKey(k)))
    const at = (n: number): boolean => seams?.atWrite?.({ tx, os, writes: n, last: n === writes.length, lose: retire }) === true
    try {
      for (let i = 0; i < writes.length; i++) {
        if (at(i)) return
        ;(writes[i] as () => IDBRequest)().addEventListener('success', () => {
          o.accepted++
        })
      }
      at(writes.length)
    } catch {
      end()
    }
  }

  return {
    readHead,
    get,
    scan,
    commit,
    close: retire,
  }
}

/** The key range of a scan over row keys, or null when it is empty. */
function scanRange(q: Readonly<RecordScanRange>, K: typeof IDBKeyRange): IDBKeyRange | null {
  let lower = q.from
  let lowerOpen = false
  if (q.after !== undefined && q.after >= q.from) {
    lower = q.after
    lowerOpen = true
  }
  if (q.to === undefined) return K.bound(rowKey(lower), ['r', []], lowerOpen, true)
  if (lower >= q.to) return null
  return K.bound(rowKey(lower), rowKey(q.to), lowerOpen, true)
}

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
//   ['m', 'head']    { layout, version, blob }   the head text; `version` is the records token
//   ['m', 'move']    { layout, meta, blob|null } `meta` is the move's own part of the legacy token,
//                                                kept after a discard(null) so the token never returns;
//                                                `blob` the progress text while a move is prepared
//   ['p', <low>]     { blob, n, size }           a page: the rows from the key `low` up to the next page's
//                                                (record-pages.ts); `n` rows, `size` as that file counts
//
// Rows stand several to a page, below the port: nothing above knows of pages. Every head record and every move
// record names the layout (`layout: LAYOUT`, the name and its version), and the seals bind it. A stock whose head
// or move names another layout or none, or that holds a row record of the layout before pages (['r', <key>]), is
// refused by every call (`RecordLayoutError`, code `damaged`) and nothing is written to it. A records or moving
// stock always has at least the page at '' (no row key is empty); an empty or legacy stock has none.
//
// Tokens: records `version` (a fresh UUID per commit); legacy and moving `<old version>+<meta>`
// (`o` for a meta never written), so a write through the old port and every stage or discard each
// give a token the stock never had: no writer through this adapter or the old port brings one back. Someone who
// puts old records back does (below). The state of a stock and its token are decided by one function (`stateOf`),
// used by every read and every commit.
//
// Sealing. Every text is stored only sealed under the DEK (sealed.ts), bound to what it is by the additional
// data (AAD): the layout, the database name, the kind of record, and its identity: a page's `low`, the head's
// token, the progress's meta. A page is sealed as bytes (record-pages.ts); the keys of its rows stand inside.
//
// What identifies a page is its `low`, the key it is stored at, and its bytes say where it ends. No id and no
// list of the pages beside them: a list would be written with every commit and grow with the stock, and a page
// is found by its key alone. Found as damage, never answered as rows: a page at another place, of another
// database or another layout (it does not open); a page whose end is not where the next page begins, so a
// missing page, one put in between, and one from before a split or merge, when the page or the one before it is
// read (a scan over the range reads both; a `get` reads only the page its key falls in); clear counts that
// differ from the page.
//
// NOT found here. Someone who can write to this IndexedDB but has not the DEK cannot make a row, a head or a value
// up. But he can put back what he copied earlier, and delete, and this goes unnoticed (each has a test named KNOWN
// LIMIT, record-store-idb.damage.test.ts and record-pages.test.ts):
//   1. an older sealing of a page at its place, while its range is the same: its rows are the old ones;
//   2. the same for a stretch of pages whose outer ends are unchanged, also from before a split or merge inside it;
//   3. the head as it was, alone, beside newer pages: `readHead` gives the old head under its old token, reads and
//      commits at that token succeed on the newer rows, and a walk under it goes on. The same for the record of a move;
//   4. the content of the lock: it is never opened, only its mark is read. Bytes that do not open, or an old one value
//      marked as the lock, which a build from before the rows would then take for the stock;
//   5. the whole database as it was at any time, or the one value of before the move with every other record deleted;
//   6. every record deleted: the stock reads as `empty`, and a create starts a new one. Nothing here tells this from a
//      database never written to;
//   7. before the rows are active: a prepared move deleted (the stock is `legacy` under the token it had before it),
//      and the version of the old value or the `meta` of a discarded move exchanged, which are the token and stand in
//      no seal (the old value is what its seal holds, whatever the token);
//   8. records under keys this store does not use.
// Damage is found by the call that reads it: a page nobody reads, and a page a commit does not look at, stays as it is.
// 1 to 3 are closed by a tree over the stock's state with its root in the head, which is the library's plan. 5 and 6
// are not, nor 7 as a whole: that takes something kept outside this database.
//
// What stands in the clear, and what may rest on it. Nothing a commit writes and no row a call answers: a commit
// opens every page it looks at, those beside its own too, and decides by what they hold (`openPage`, `holdToOpened`).
//   page: its key `low`        in its seal; and the page before it names it as its end
//   page: `n`, `size`          held to the rows when the page opens. Before that they say only how many pages a scan
//                              reads at once and what a read-ahead counts; both open every page before a row is given
//   head: `version`, `layout`  in its seal; `layout` first refuses a stock of another layout
//   move: `meta`, `layout`     in the seal of the progress. After a discard(null) there is no progress: `meta` is then
//                              only the second part of the legacy token
//   'state': `version`         the first part of the legacy token, not in its seal (the format of the old store)
//   'state': `lock`            whether it is the lock: without the head it belongs to, or the head without it, the
//                              stock is damaged
//   a seal's `iv`              whether two records are one sealing is asked of every byte, not of the iv
//
// Every record read is first held to the shape this store writes (`oldRec`, `headRec`, `moveRec`, `pageRec`): one
// that has not got it is damage, in every call that meets it.
//
// The lock is sealed as the old store seals its value (AAD = database name), so an older reader opens
// it. A page, head or progress that does not open fails the call with `damaged`; it is never left out.
// The old value is opened only by readHead (it can be megabytes); get and scan open the head or the
// progress beside their pages. Head and progress are sealed with a one-character prefix, because the sealer's
// TextDecoder drops a leading U+FEFF that a value must keep.
//
// One transaction per read call. A read takes the head records and its pages in one readonly transaction (with
// `version`, the token read there is compared there); a scan reads pages by getAll/getAllKeys in chunks and stops
// at the limit or at 4 MiB, never the whole store. No memory of pages is kept between calls, with one exception: the
// read-ahead of a consumer that walks the stock scan by scan (record-read-ahead.ts). What it holds is answered only
// under the token of its transaction, and only when a transaction begun within the call reads that token again; the
// argument stands at `scanAhead`. Every other call finds its pages by their keys in its own transaction, so there is
// nothing a foreign write could make stale.
//
// A commit prepares first (WebCrypto cannot run inside a transaction): it reads in readonly transactions what it
// stands on, the head records, the pages its keys fall in and, where a page lost something, the neighbours it might
// merge with, all under the expected token; it opens every one of them, forms the new pages and seals everything.
// Then in one readwrite transaction with `durability: 'strict'` it reads the head records and the pages it replaces
// again, checks state, token, kind, that the pages are the ones it prepared from, and adds, and writes the head,
// every new page and the deletion of every page that is gone. Its outcome is decided from the
// transaction's events by `commitOutcome` (table at the function). Before an `unknown` answer the
// attempt may still be running; IndexedDB itself orders every later transaction on `holder`, from any
// connection, after it, so no later read or commit overtakes it.
//
// Connections, closing and GC follow store-idb.ts: the database is opened lazily with version 1 (an opening
// that fails fails the calls that wait for it, the next call opens anew); a connection the browser closes
// retires the store (every later call rejects `failed`); a versionchange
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
import type { ClockPort } from '../../platform/ports'
import { openDb, req } from './idb'
import type { SealedBlob, Sealer } from './sealed'
import { changePages, decodePage, encodePage, holdToOpened, ROW_FRAME, type Near, type Page, type PageRow, type PageWrites } from './record-pages'
import { AHEAD_PAGES, readAhead, type AheadState, type Answer, type ReadAhead } from './record-read-ahead'

const OS = 'holder'
const OLD = 'state'
const HEAD = ['m', 'head']
const MOVE = ['m', 'move']
/** the layout of the rows and its version: part of every seal, and in the clear on the head and the move */
export const LAYOUT = 'record-pages/1'
const PAGE = (low: string): [string, string] => ['p', low]
/** every page key: ['p'] sorts before ['p', <any string>], ['p', []] after it */
const allPages = (K: typeof IDBKeyRange): IDBKeyRange => K.bound(['p'], ['p', []], false, true)
/** the records of the layout before pages, one per row */
const oldRows = (K: typeof IDBKeyRange): IDBKeyRange => K.bound(['r'], ['r', []], false, true)
/** pages a scan reads per getAll/getAllKeys pair; the smaller for a scan of few rows */
const SCAN_CHUNK = 16
const SCAN_CHUNK_FEW = 2
/** a scan of at most this many rows is a short one: it reads few pages at a time, and nothing is read ahead for it */
const FEW_ROWS = 32
/** a read-ahead no scan came for in this time is let go */
export const AHEAD_IDLE_MS = 2000

interface OldRec {
  readonly version: string
  readonly blob: SealedBlob
  readonly lock?: true
}
interface HeadRec {
  readonly layout: string
  readonly version: string
  readonly blob: SealedBlob
}
interface MoveRec {
  readonly layout: string
  readonly meta: string
  readonly blob: SealedBlob | null
}
interface PageRec {
  readonly blob: SealedBlob
  readonly n: number
  readonly size: number
}

// The one check of the shape of every record read from the database, a function per kind: exactly the fields this
// store writes, each of its type. Null: malformed, which is damage, whatever it is and wherever it was read.
const isA = (x: unknown, tag: string): boolean => Object.prototype.toString.call(x) === `[object ${tag}]`
const fields = (x: unknown, names: readonly string[]): Record<string, unknown> | null => {
  // what a structured clone gives back is plain data: own fields, no getters
  if (!isA(x, 'Object')) return null
  const own = Object.keys(x as object)
  return own.length === names.length && names.every((n) => own.includes(n)) ? (x as Record<string, unknown>) : null
}
const isBytes = (x: unknown, fits: (length: number) => boolean): boolean => isA(x, 'Uint8Array') && isA((x as Uint8Array).buffer, 'ArrayBuffer') && fits((x as Uint8Array).length)
const isSeal = (x: unknown): x is SealedBlob => {
  const b = fields(x, ['iv', 'ct'])
  // AES-GCM as sealed.ts writes it: an iv of 12 bytes, and at least the tag
  return b !== null && isBytes(b.iv, (n) => n === 12) && isBytes(b.ct, (n) => n >= 16)
}
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0
const oldRec = (x: unknown): OldRec | null => {
  const r = fields(x, ['version', 'blob']) ?? fields(x, ['version', 'blob', 'lock'])
  return r !== null && typeof r.version === 'string' && isSeal(r.blob) && (!('lock' in r) || r.lock === true) ? (r as unknown as OldRec) : null
}
const headRec = (x: unknown): HeadRec | null => {
  const r = fields(x, ['layout', 'version', 'blob'])
  return r !== null && r.layout === LAYOUT && typeof r.version === 'string' && isSeal(r.blob) ? (r as unknown as HeadRec) : null
}
const moveRec = (x: unknown): MoveRec | null => {
  const r = fields(x, ['layout', 'meta', 'blob'])
  return r !== null && r.layout === LAYOUT && typeof r.meta === 'string' && (r.blob === null || isSeal(r.blob)) ? (r as unknown as MoveRec) : null
}
/** throws `damaged`: a page is asked for where one must stand */
const pageRec = (x: unknown): PageRec => {
  const r = fields(x, ['blob', 'n', 'size'])
  if (r === null || !isSeal(r.blob) || !isCount(r.n) || !isCount(r.size)) throw damaged('a page record is malformed')
  return r as unknown as PageRec
}
/** the low of a page from its key; throws `damaged` */
const lowOf = (key: IDBValidKey): string => {
  const low: unknown = Array.isArray(key) && key.length === 2 ? key[1] : null
  if (typeof low !== 'string') throw damaged('a page stands under a key that is none')
  return low
}
/** the layout a head or move of another one names; null: it is of this one, or no such record at all */
const otherLayout = (x: unknown): string | null => {
  if (!isA(x, 'Object')) return null
  const { layout } = x as { layout?: unknown }
  return layout === LAYOUT ? null : typeof layout === 'string' ? layout : 'no layout named'
}

/** What a transaction reads before anything else: the records that make the head, their shapes checked. */
interface Frame {
  readonly old: OldRec | undefined
  readonly head: HeadRec | undefined
  readonly move: MoveRec | undefined
  /** whether any page stands */
  readonly pages: boolean
  /** why the stock is refused whatever else stands: a record of another layout, or a malformed one */
  readonly refused: Refused | null
}

type Sound = { readonly kind: RecordHead['kind']; readonly token: string | null }
/** `layout`: the stock is not damaged but kept in another layout, the one named */
type Refused = { readonly damaged: string; readonly layout?: string }
type StockState = Sound | Refused

/** The stock is kept in a layout this build does not read (an older or a newer one). Its code is `damaged`, the
 *  port's word for a stock every call refuses; it is not broken, and nothing was written to it. */
export class RecordLayoutError extends RecordStoreError {
  readonly layout: string
  constructor(layout: string) {
    super('damaged', `record store: the stock is kept in another layout (${layout}); this build reads and writes ${LAYOUT} only. Nothing was changed.`)
    this.name = 'RecordLayoutError'
    this.layout = layout
  }
}

/** The state of a stock and its token: the one place that decides them (reads and commits). */
export function stateOf(f: Frame): StockState {
  const { old, head, move } = f
  if (f.refused !== null) return f.refused
  const moving = move !== undefined && move.blob !== null
  if (head !== undefined) {
    if (old === undefined || old.lock !== true) return { damaged: 'a head without the lock' }
    if (moving) return { damaged: 'a head beside a move in progress' }
    if (!f.pages) return { damaged: 'a head without a page' }
    return { kind: 'records', token: head.version }
  }
  if (old?.lock === true) return { damaged: 'the lock without a head' }
  if (moving) {
    if (old === undefined) return { damaged: 'a move without the legacy value' }
    if (!f.pages) return { damaged: 'a move without a page' }
    return { kind: 'moving', token: legacyToken(old, move) }
  }
  if (f.pages) return { damaged: 'pages without a head, a lock or a move' }
  if (old !== undefined) return { kind: 'legacy', token: legacyToken(old, move) }
  return { kind: 'empty', token: null }
}

const foreign = (layout: string): Refused => ({ damaged: `another layout: ${layout}`, layout })

const legacyToken = (old: OldRec, move: Pick<MoveRec, 'meta'> | undefined): string => `${old.version}+${move?.meta ?? 'o'}`

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
/** whether two records hold the same sealing: every byte of it, not the IV alone, which stands in the clear */
const sameSeal = (a: SealedBlob, b: SealedBlob): boolean => sameBytes(a.iv, b.iv) && sameBytes(a.ct, b.ct)
const samePage = (a: PageRec, b: PageRec): boolean => a.n === b.n && a.size === b.size && sameSeal(a.blob, b.blob)

const damaged = (why: string, cause?: unknown): RecordStoreError =>
  new RecordStoreError('damaged', `record store: the stock is damaged: ${why}`, cause === undefined ? undefined : { cause })

const refusal = (st: Refused): RecordStoreError => (st.layout === undefined ? damaged(st.damaged) : new RecordLayoutError(st.layout))

/** the TypeErrors that are the caller's: its change does not fit the stock. Any other TypeError is a fault */
const callers = new WeakSet<TypeError>()
const refuseRequest = (why: string): TypeError => {
  const e = new TypeError(`record store: ${why}`)
  callers.add(e)
  return e
}

async function readFrame(os: IDBObjectStore, K: typeof IDBKeyRange): Promise<Frame> {
  // undefined: no record; a record that is `undefined` itself is told from none by its key
  const at = async (key: IDBValidKey): Promise<unknown> => {
    const [rec, k] = await Promise.all([req(os.get(key)) as Promise<unknown>, req(os.getKey(key))])
    return rec === undefined && k !== undefined ? null : rec
  }
  const [o, h, m, page, row] = await Promise.all([at(OLD), at(HEAD), at(MOVE), req(os.getKey(allPages(K))), req(os.getKey(oldRows(K)))])
  if (page !== undefined) lowOf(page)
  const [old, head, move] = [o === undefined ? o : oldRec(o), h === undefined ? h : headRec(h), m === undefined ? m : moveRec(m)]
  const layout = row !== undefined ? 'one record per row' : (otherLayout(h) ?? otherLayout(m))
  const malformed = old === null ? 'the one value or lock' : head === null ? 'the head' : move === null ? 'the move' : null
  return {
    old: old ?? undefined,
    head: head ?? undefined,
    move: move ?? undefined,
    pages: page !== undefined,
    refused: layout !== null ? foreign(layout) : malformed !== null ? { damaged: `the record of ${malformed} is malformed` } : null,
  }
}

// ---------------------------------------------------------------------------------------------------
// The outcome of a commit.

/** What a commit's readwrite transaction showed, in the order it was seen. */
export interface CommitObservation {
  /** the first end seen: the transaction's `complete` or `abort`; `closed`: the connection's close
   *  event; `frozen`: the page froze; `lost`: the commit ended itself (a read of its transaction failed,
   *  or a write threw) and the transaction could not be aborted any more */
  end: 'complete' | 'abort' | 'closed' | 'frozen' | 'lost'
  /** the name of the transaction's error at `abort` (null: none, as after `abort()`) */
  txError: string | null
  /** the name of the first request error (a request's `error` event), if any */
  requestError: string | null
  /** how many write requests the commit placed before the end; one that threw is not placed */
  issued: number
  /** how many of them succeeded before the end */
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
 *   lost       the transaction could not be aborted, no write was placed  failed   (it had ended or was ending by
 *                                                                                  itself, and nothing in it
 *                                                                                  could have been written)
 *   lost       the same after a write was placed                          unknown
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
      return 'unknown'
    case 'lost':
      // whoever ends a commit so places nothing after it (`end`): what was not placed by now never is
      return o.issued === 0 ? 'failed' : 'unknown'
  }
}

// ---------------------------------------------------------------------------------------------------
// Seams for tests: what a database does on its own, injected at the points it would happen.

/** A commit at one of its writes, for a fault plan. */
export interface CommitAt {
  readonly tx: IDBTransaction
  readonly os: IDBObjectStore
  /** writes issued so far (head, lock, progress, then the pages written, then the pages deleted) */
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
  /** what the read-ahead holds, at every change */
  ahead?(s: AheadState): void
}

export interface IdbRecordStore extends RecordStore {
  close(): void
}

/** `idb` and `keyRange` the factory and its key ranges (the browser's, or fake-indexeddb's in tests);
 *  `name` the holder database (the same as store-idb.ts's); `sealer` the DEK's sealer; `uuid` fresh
 *  tokens; `clock` the device clock, for letting go of a read-ahead no scan comes for; `seams` only for tests. */
export function idbRecordStore(opts: { idb: IDBFactory; keyRange: typeof IDBKeyRange; name: string; sealer: Sealer; uuid: () => string; clock: Pick<ClockPort, 'now' | 'setTimer'>; seams?: RecordStoreSeams }): IdbRecordStore {
  const { name, sealer, clock, seams, keyRange: K } = opts
  const sealPrefix = 'v'
  const aad = (what: string, id: string): string => `${LAYOUT}\u0000${name}\u0000${what}\u0000${id}`
  const seal = (what: 'head' | 'progress', id: string, text: string): Promise<SealedBlob> => sealer.sealText(aad(what, id), sealPrefix + text)
  const open = async (what: 'head' | 'progress', id: string, blob: SealedBlob): Promise<string> => {
    let text: string
    try {
      text = await sealer.openText(aad(what, id), blob)
    } catch (e) {
      throw damaged(`the ${what} does not open`, e)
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
    letAheadGo()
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
    if (db !== null) return db
    const opening = openDb(opts.idb, name, [OS]).then((d) => {
      // the browser closed the connection: the store retires; in-flight commits end unknown
      d.onclose = () => retire()
      return d
    })
    // an opening that failed is the end of the calls that wait for it, not of the store: the next call opens anew
    opening.catch(() => {
      if (db === opening) db = null
    })
    return (db = opening)
  }

  /** frame and rows in one readonly transaction; an IndexedDB error is `failed` */
  const readTx = async <T>(point: 'read' | 'pre', fetch: (os: IDBObjectStore, st: Sound) => Promise<T>): Promise<{ f: Frame; st: Sound; got: T }> => {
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
    if ('damaged' in out.st) throw refusal(out.st)
    return { f: out.f, st: out.st, got: out.got as T }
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

  // --- pages in a transaction -------------------------------------------------------------------------
  /** a page as stored, unopened: its place, the low of the page after it (null: the last), and its record */
  type StoredPage = { readonly low: string; readonly high: string | null; readonly rec: PageRec }
  /** the stored pages that opened and hold what they should; only `openPage` adds to it */
  const opened = new WeakSet<StoredPage>()
  /** the low of the page a key falls in: the greatest low up to it. Null: no page there, which is damage */
  const lowAt = async (os: IDBObjectStore, key: string): Promise<string | null> => {
    const c = await req(os.openKeyCursor(K.bound(['p'], PAGE(key)), 'prev'))
    return c === null ? null : lowOf(c.key)
  }
  /** the low of the page after `low`, null when none */
  const lowAfter = async (os: IDBObjectStore, low: string): Promise<string | null> => {
    const k = await req(os.getKey(K.bound(PAGE(low), ['p', []], true, true)))
    return k === undefined ? null : lowOf(k)
  }
  /** the pages at these lows, each once, in key order */
  const pagesAt = (os: IDBObjectStore, lows: Iterable<string>): Promise<StoredPage[]> =>
    Promise.all(
      [...new Set(lows)].sort().map(async (low) => {
        const [rec, high] = await Promise.all([req(os.get(PAGE(low))) as Promise<unknown>, lowAfter(os, low)])
        return { low, high, rec: pageRec(rec) }
      }),
    )
  /** the pages keys fall in, and those at the lows of `also`; a string: what is damaged */
  const pagesOfKeys = async (os: IDBObjectStore, keys: readonly RecordKey[], also: readonly string[] = []): Promise<{ at: string[]; pages: StoredPage[] } | string> => {
    const [at, first] = await Promise.all([Promise.all(keys.map((k) => lowAt(os, k))), req(os.getKey(PAGE('')))])
    if (first === undefined || at.includes(null)) return NO_FIRST
    return { at: at as string[], pages: await pagesAt(os, [...(at as string[]), ...also]) }
  }
  const NO_FIRST = 'the first page is missing'
  /** opens a page and holds it to its place, its range and its record: the only way from a stored page to a `Page` */
  const openPage = async (p: StoredPage): Promise<Page<StoredPage>> => {
    let bytes: Uint8Array<ArrayBuffer>
    try {
      bytes = await sealer.openBytes(aad('page', p.low), p.rec.blob)
    } catch (e) {
      throw damaged(`the page at '${p.low}' does not open`, e)
    }
    try {
      const { low, high, rec } = p
      const rows = decodePage(bytes, { low, high, n: rec.n, size: rec.size })
      opened.add(p)
      return { low, high, n: rec.n, size: rec.size, rows, stored: p }
    } catch (e) {
      throw damaged(`the page at '${p.low}': ${e instanceof Error ? e.message : String(e)}`, e)
    }
  }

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
      return hasPages(st) ? pagesOfKeys(os, r.keys) : { at: [], pages: [] }
    })
    await openFrame(f, false)
    if (got === null) return { ok: false, reason: 'conflict' }
    if (typeof got === 'string') throw damaged(got)
    const values = new Map(await Promise.all(got.pages.map(async (p) => [p.low, new Map((await openPage(p)).rows.map((x) => [x.key, x.value]))] as const)))
    return {
      ok: true,
      rows: r.keys.flatMap((key, i) => {
        const value = values.get(got.at[i] as string)?.get(key)
        return value === undefined ? [] : [{ key, value }]
      }),
    }
  }

  type Scan = ReturnType<typeof recordScanRequest>['range']
  /** where a scan begins: at `from`, or after a key at or past it */
  const lowerOf = (q: Scan): { readonly key: RecordKey; readonly onward: boolean } =>
    q.after !== undefined && q.after >= q.from ? { key: q.after, onward: true } : { key: q.from, onward: false }

  /** the answer of a scan from the rows of its pages in key order: which of them belong to it and where it ends */
  const answerOf = (q: Scan): Answer<Extract<RecordScanResult, { ok: true }>> => {
    const { key: lower, onward } = lowerOf(q)
    const rows: RecordRow[] = []
    let bytes = 0
    let more = false
    return {
      take(r) {
        if (onward ? r.key <= lower : r.key < lower) return 'next'
        if (q.to !== undefined && r.key >= q.to) return 'done'
        const size = r.key.length + r.bytes
        // the answer ends at its limit or before the row that would take it over pageBytes (the first row always)
        if (rows.length === q.limit || (rows.length > 0 && bytes + size > RECORD_LIMITS.pageBytes)) {
          more = true
          return 'done'
        }
        rows.push({ key: r.key, value: r.value })
        bytes += size
        return 'next'
      },
      result: () => ({ ok: true, rows, more }),
    }
  }

  // --- the read-ahead ---------------------------------------------------------------------------------
  // When. A consumer that walks the stock shows it with its second scan: the same range and token, `after` the last
  // key of the answer before, which said `more`. That scan starts the read-ahead, over the rest of its own range. Not
  // the first scan, whatever its bounds: a loop that clears a stock scans the front of it each time and commits, and
  // looks the same until then. Not a scan without `version`, which promises no one stock over several calls; and not
  // a short one. There is one read-ahead at a time.
  //
  // Let go: by a scan that does not go on where the last answer ended, by any own commit (before it does anything,
  // and at its end), by an error, by closing, and after AHEAD_IDLE_MS without a scan.

  /** Where a walk through the stock stands: the scan that goes on from here is the one with `after` = `last`. Taken
   *  by the call that goes on, so two calls never answer from one read-ahead. */
  interface Walk {
    readonly version: string
    readonly from: RecordKey
    readonly to: RecordKey | undefined
    readonly last: RecordKey
    readonly ahead: ReadAhead | null
  }
  let walk: Walk | null = null
  /** the one read-ahead there is, taken by a call or waiting in `walk` */
  let ahead: ReadAhead | null = null
  /** takes back the timer of a read-ahead waiting in `walk` */
  let awake: () => void = () => undefined
  /** counts what ends every walk: own commits and closing */
  let ends = 0
  const letAheadGo = () => {
    ends++
    walk = null
    awake()
    ahead?.drop()
    ahead = null
  }
  const leave = (a: ReadAhead | null) => {
    a?.drop()
    if (ahead === a) ahead = null
  }

  const scan = async (range: RecordScanRange, version?: string): Promise<RecordScanResult> => {
    ensureOpen()
    const { range: q, version: v } = recordScanRequest(range, version)
    const since = ends
    const on = walk
    walk = null
    awake()
    const goesOn = on !== null && on.version === v && on.from === q.from && on.to === q.to && on.last === q.after && q.limit > FEW_ROWS
    if (!goesOn) leave(on?.ahead ?? null)
    let mine = goesOn ? on.ahead : null
    try {
      let r: RecordScanResult | null = null
      if (goesOn && (mine !== null || ahead === null)) {
        const first = mine === null
        mine ??= ahead = readAhead<PageRec>({ page: pageRec, open: async (low, high, rec) => (await openPage({ low, high, rec })).rows, watch: seams?.ahead?.bind(seams) })
        r = await scanAhead(q, on.version, mine, first)
        if (r === null || !r.ok || !r.more) {
          leave(mine)
          mine = null
        }
      }
      // what the read-ahead could not answer, whatever the reason, is read here, and what is wrong is found here
      r ??= await scanPages(q, v)
      if (r.ok && r.more && v !== undefined && q.limit > FEW_ROWS && since === ends && walk === null) {
        walk = { version: v, from: q.from, to: q.to, last: (r.rows[r.rows.length - 1] as RecordRow).key, ahead: mine }
        if (mine !== null) awake = clock.setTimer(clock.now() + AHEAD_IDLE_MS, letAheadGo)
      } else leave(mine)
      return r
    } catch (e) {
      leave(mine)
      throw e
    }
  }

  /**
   * The answer of a scan from the read-ahead `a`, under the token `v`; null when `a` cannot give it.
   *
   * Why it is an answer the port promises. The port wants of a scan with `version` that its rows are those of one
   * complete stock, the one of some moment during the call, and a conflict unless that stock is at `version`.
   *   - One stock, and at `v`: every page of `a` was read in one readonly transaction in which the head records were
   *     read too and gave the token `v` (`first`, below). A readonly transaction sees one state throughout, whatever
   *     others commit.
   *   - The stock of a moment during the call: the first scan creates that transaction itself, within its call. Every
   *     later scan reads the token again in a readonly transaction created within its own call (`tokenNow`), as any
   *     scan does, and answers only if it is `v`. Every commit through this adapter, of this connection or another,
   *     and every write of the old port writes a token that never was. So among these writers the same token read later
   *     says that no commit has ended between the two transactions, and the rows of the first are those the second
   *     would have read. (Someone who puts an old head back brings its token back: head of this file, NOT found, 3.
   *     Then the rows are those that belonged to that head, where a scan of its own reads the pages standing now.)
   * So it is no weaker than the check of a scan that reads its own pages: that check too says what the stock was at a
   * moment within the call, and a commit after it, before the answer reaches the caller, is not seen by either. Where
   * it ends: at the first own check that gives another token (`conflict`), and with it goes everything held. Nothing
   * rests on the first transaction being still open: it may have ended, and a commit of another tab may have ended
   * before this call, which then finds its token. Nor is anything taken from the order in which events of different
   * transactions or tabs arrive. Not seen, as by a scan of its own: records changed without a new token, which no
   * writer of this store does; for pages still held it is noticed later here than there.
   */
  const scanAhead = async (q: Scan, v: string, a: ReadAhead, first: boolean): Promise<RecordScanResult | null> => {
    const answer = () => a.answer(answerOf(q))
    if (!first) {
      // side by side: the check waits for reads asked for before it, the answer for pages
      const [token, r] = await Promise.all([tokenNow(), answer()])
      return token === v ? r : { ok: false, reason: 'conflict' }
    }
    const { f, got } = await readTx('read', async (os, st) => {
      if (st.token !== v) return 'conflict'
      const { key: lower } = lowerOf(q)
      if (!hasPages(st) || (q.to !== undefined && lower >= q.to)) return null
      const low = await lowAt(os, lower)
      if (low === null) return null
      const lows = (await req(os.getAllKeys(K.bound(PAGE(low), q.to === undefined ? ['p', []] : PAGE(q.to), false, true), AHEAD_PAGES + 1))).map(lowOf)
      const whole = lows.length <= AHEAD_PAGES
      const end = whole ? await lowAfter(os, lows[lows.length - 1] as string) : (lows.pop() as string)
      if (a.dropped) return null
      a.start({ os, keyOf: PAGE, range: (from, to) => K.bound(PAGE(from), PAGE(to)), lows, end, whole })
      return 'started'
    })
    const [, r] = await Promise.all([openFrame(f, false), got === 'started' ? answer() : null])
    return got === 'conflict' ? { ok: false, reason: 'conflict' } : r
  }
  /** the token of the stock, from a transaction of its own, everything a scan checks beside its pages checked */
  const tokenNow = async (): Promise<string | null> => {
    const { f, st } = await readTx('read', async () => undefined)
    await openFrame(f, false)
    return st.token
  }

  const scanPages = async (q: Scan, v: string | undefined): Promise<RecordScanResult> => {
    const { key: lower } = lowerOf(q)
    const { f, got } = await readTx('read', async (os, st) => {
      if (v !== undefined && st.token !== v) return null
      const pages: StoredPage[] = []
      if (!hasPages(st) || (q.to !== undefined && lower >= q.to)) return pages
      const first = await lowAt(os, lower)
      if (first === null) return NO_FIRST
      // Whole pages, until those after the first hold one row more than the limit, or more than a scan may carry:
      // of the first page alone it is not known how many of its rows lie in the range
      const chunk = q.limit <= FEW_ROWS ? SCAN_CHUNK_FEW : SCAN_CHUNK
      const upper = q.to === undefined ? ['p', []] : PAGE(q.to)
      const read: Omit<StoredPage, 'high'>[] = []
      let n = 0
      let bytes = 0
      let rest = K.bound(PAGE(first), upper, false, true)
      for (let full = false; !full; ) {
        const [recs, keys] = await Promise.all([req(os.getAll(rest, chunk)) as Promise<unknown[]>, req(os.getAllKeys(rest, chunk))])
        for (let i = 0; i < recs.length && !full; i++) {
          const rec = pageRec(recs[i])
          read.push({ low: lowOf(keys[i] as IDBValidKey), rec })
          if (read.length === 1) continue
          n += rec.n
          bytes += rec.size - rec.n * ROW_FRAME
          full = n > q.limit || bytes > RECORD_LIMITS.pageBytes
        }
        if (recs.length < chunk) break
        rest = K.bound(PAGE((read[read.length - 1] as { low: string }).low), upper, true, true)
      }
      const end = await lowAfter(os, (read[read.length - 1] as { low: string }).low)
      read.forEach((p, i) => pages.push({ ...p, high: i + 1 < read.length ? (read[i + 1] as { low: string }).low : end }))
      return pages
    })
    await openFrame(f, false)
    if (got === null) return { ok: false, reason: 'conflict' }
    if (typeof got === 'string') throw damaged(got)
    const answer = answerOf(q)
    for (const r of (await Promise.all(got.map(openPage))).flatMap((p) => p.rows)) if (answer.take(r) === 'done') break
    return answer.result()
  }

  type Ids = { readonly version: string; readonly lock: string; readonly meta: string }
  type Blobs = { readonly head: SealedBlob | null; readonly lock: SealedBlob | null; readonly progress: SealedBlob | null }
  /** the sealed head and progress seen before the transaction, and whether each opened */
  type Seen = ReadonlyArray<{ readonly blob: SealedBlob; readonly opens: boolean }>
  /** what a commit read before its transaction, and the pages it will leave: `replaced` are the stored pages it stands
   *  on, `put` and `del` what is written; held to `holdToOpened` before it is returned */
  interface Plan extends Omit<PageWrites<StoredPage>, 'put'> {
    readonly seen: Seen
    /** the token its pages were read under; undefined: no page was read (the stock was not at the expected
     *  token, not of a kind that fits, or damaged), and the transaction answers or refuses */
    readonly token: string | null | undefined
    /** a page read does not open or does not hold what it should */
    readonly damage: RecordStoreError | null
    /** the first `add` that has a row */
    readonly exists: RecordKey | null
    /** rows that stay: for a discard that ends the move */
    readonly left: number
    readonly put: ReadonlyArray<readonly [string, PageRec]>
  }

  const commit = async (expected: string | null, change: RecordChange): Promise<RecordCommitResult> => {
    ensureOpen()
    // copied and checked before the first wait
    const q = recordCommitRequest(expected, change)
    // nothing read before it is answered after it, and its transaction waits for no read-ahead
    letAheadGo()
    const ids: Ids = { version: opts.uuid(), lock: opts.uuid(), meta: opts.uuid() }
    try {
      const [blobs, plan] = await Promise.all([sealFrame(q, ids), prepare(q)])
      await seams?.beforeTransaction?.('commit')
      ensureOpen()
      const d = await connection()
      return await transact(d, q, ids, blobs, plan)
    } catch (e) {
      if (e instanceof RecordStoreError || callers.has(e as TypeError)) throw e
      // nothing was written: sealing, opening the database or the transaction itself failed first
      throw new RecordStoreError('failed', 'record store: the commit failed before its transaction', { cause: e })
    } finally {
      letAheadGo()
    }
  }

  const sealFrame = async (q: RecordCommitRequest, ids: Ids): Promise<Blobs> => {
    const [head, lock, progress] = await Promise.all([
      q.head === null ? null : seal('head', ids.version, q.head),
      q.lock === null ? null : sealer.sealText(name, q.lock),
      q.progress === null ? null : seal('progress', ids.meta, q.progress),
    ])
    return { head, lock, progress }
  }

  /** What a commit stands on, read and opened before its transaction, and the pages it will write. It decides
   *  nothing: what it finds is answered by the transaction, at the token it finds there. A read that fails ends
   *  the commit as `failed`: nothing was written. */
  const prepare = async (q: RecordCommitRequest): Promise<Plan> => {
    const seen: Array<Seen[number]> = []
    const none: Plan = { seen, token: undefined, damage: null, exists: null, left: 0, replaced: [], put: [], del: [] }
    const keys = [...q.put.map((r) => r.key), ...q.add.map((r) => r.key), ...q.del]
    let pre: { f: Frame; st: Sound; got: { pages: StoredPage[] } | string | null }
    try {
      pre = await readTx('pre', async (os, st) => {
        if (st.token !== q.expected || !recordKindFits(q.kind, st.kind)) return null
        if (!hasPages(st)) return { pages: [] }
        if (!endsMove(q)) return pagesOfKeys(os, keys)
        // the end of a move takes every page: the first too, where it is empty and no key names it, and one more than
        // its keys name, if there is one; it holds a row, or the stock is damaged
        const named = await pagesOfKeys(os, keys, [''])
        if (typeof named === 'string') return named
        const lows = new Set(named.pages.map((p) => p.low))
        const further = (await req(os.getAllKeys(allPages(K), lows.size + 1))).map(lowOf).find((low) => !lows.has(low))
        return further === undefined ? named : { pages: [...named.pages, ...(await pagesAt(os, [further]))] }
      })
    } catch (e) {
      if (e instanceof RecordStoreError && e.code === 'damaged') return none
      throw e
    }
    const { f, st, got } = pre
    const check = async (what: 'head' | 'progress', id: string, blob: SealedBlob) => {
      try {
        await open(what, id, blob)
        seen.push({ blob, opens: true })
      } catch {
        seen.push({ blob, opens: false })
      }
    }
    await Promise.all([f.head ? check('head', f.head.version, f.head.blob) : null, f.move?.blob ? check('progress', f.move.meta, f.move.blob) : null])
    if (got === null) return none
    if (typeof got === 'string') return { ...none, token: st.token, damage: damaged(got) }
    try {
      const plan: Plan = { ...none, token: st.token, ...(await planPages(q, st, got.pages)) }
      holdToOpened({ ...plan, put: plan.put.map(([low]) => low) }, (p) => opened.has(p), !hasPages(st))
      return plan
    } catch (e) {
      if (e instanceof RecordStoreError && e.code === 'damaged') return { ...none, token: st.token, damage: e }
      throw e
    }
  }

  const planPages = async (q: RecordCommitRequest, st: Sound, unopened: readonly StoredPage[]): Promise<Partial<Plan>> => {
    // the first rows of a stock: its first page, not stored yet
    const touched: Page<StoredPage>[] = hasPages(st) ? await Promise.all(unopened.map(openPage)) : [{ low: '', high: null, n: 0, size: 0, rows: [], stored: null }]
    const standing = new Set(touched.flatMap((p) => p.rows.map((r) => r.key)))
    const exists = q.add.find((r) => standing.has(r.key))?.key ?? null
    /** the stored pages opened for this commit, by low */
    const read = new Map(touched.flatMap((p) => (p.stored === null ? [] : [[p.low, p.stored]])))
    const each = () => [...read.values()].map((p) => ({ pages: [p], end: p.high }))
    // nothing will be written: the transaction still holds the pages this rests on to what was read
    if (exists !== null) return { exists, replaced: each() }
    if (endsMove(q)) return { left: standing.size - q.del.filter((k) => standing.has(k)).length, replaced: each(), del: [...read.keys()] }
    const row = (r: RecordRow): readonly [RecordKey, PageRow] => [r.key, { key: r.key, value: r.value, bytes: recordTextBytes(r.value) }]
    const after = await changePages(touched, { set: new Map([...q.put, ...q.add].map(row)), del: new Set(q.del) }, {
      near: async (asks) => {
        const { got } = await readTx('pre', async (os, s) => (s.token === st.token ? neighbours(os, asks) : null))
        // the token moved: the transaction finds out for itself, and answers the conflict (or, should the old token be
        // there again, `failed`: nothing was read under it)
        if (got === null) return null
        if (typeof got === 'string') throw damaged(got)
        // every one is opened, also one that will stay as it is: whether it does is decided by what it holds
        const pages = await Promise.all(got.filter((p) => !read.has(p.low)).map(openPage))
        for (const p of pages) read.set(p.low, p.stored as StoredPage)
        return pages
      },
    })
    if (after === null) return { token: undefined }
    const write = after.filter((p) => p.stored === null)
    const stay = new Set(after.flatMap((p) => (p.stored === null ? [] : [p.low])))
    const gone = [...read.values()].filter((p) => !stay.has(p.low)).sort((a, b) => (a.low < b.low ? -1 : 1))
    const lows = new Set(write.map((p) => p.low))
    const put = await Promise.all(
      write.map(async (p) => {
        return [p.low, { blob: await sealer.sealBytes(aad('page', p.low), encodePage(p.high, p.rows)), n: p.n, size: p.size }] as const
      }),
    )
    // stretches of the chain: pages that follow one another
    const replaced: Array<{ pages: StoredPage[]; end: string | null }> = []
    for (const p of gone) {
      const last = replaced[replaced.length - 1]
      if (last?.end === p.low) {
        last.pages.push(p)
        last.end = p.high
      } else replaced.push({ pages: [p], end: p.high })
    }
    return { replaced, put, del: gone.map((p) => p.low).filter((low) => !lows.has(low)) }
  }

  /** the pages asked for beside a page (record-pages.ts, `Near`); a string: what is damaged */
  const neighbours = async (os: IDBObjectStore, asks: readonly Near[]): Promise<StoredPage[] | string> => {
    const found = await Promise.all(
      asks.map(async (a) => {
        if ('from' in a) {
          const lows = (await req(os.getAllKeys(K.bound(PAGE(a.from), ['p', []], false, true), a.count))).map(lowOf)
          return lows[0] === a.from ? lows : null
        }
        const lows: string[] = []
        for (let low = a.before; lows.length < a.count && low !== ''; ) {
          const c = await req(os.openKeyCursor(K.bound(['p'], PAGE(low), false, true), 'prev'))
          if (c === null) return null
          low = lowOf(c.key)
          lows.push(low)
        }
        return lows
      }),
    )
    if (found.includes(null)) return 'a page beside another is missing'
    return pagesAt(os, (found as string[][]).flat())
  }

  const transact = (d: IDBDatabase, q: RecordCommitRequest, ids: Ids, blobs: Blobs, plan: Plan): Promise<RecordCommitResult> =>
    new Promise<RecordCommitResult>((resolve, reject) => {
      const tx = d.transaction(OS, 'readwrite', { durability: 'strict' })
      const os = tx.objectStore(OS)
      const o: { end: CommitObservation['end'] | null; txError: string | null; requestError: string | null; issued: number; accepted: number } = { end: null, txError: null, requestError: null, issued: 0, accepted: 0 }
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
        else if (outcome === 'failed') reject(new RecordStoreError('failed', `record store: the transaction aborted (${o.requestError ?? o.txError ?? tx.error?.name ?? 'aborted'})`, { cause: tx.error }))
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
       *  not known, unless nothing was placed in it. Nothing is placed after it: every caller returns */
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
        try {
          f = await readFrame(os, K)
          const st = stateOf(f)
          if ('damaged' in st) return answer({ error: refusal(st) })
          const sealedOn = [f.head?.blob, f.move?.blob ?? undefined].flatMap((b) => (b === undefined ? [] : [plan.seen.find((s) => sameSeal(s.blob, b))?.opens]))
          if (sealedOn.includes(false)) return answer({ error: damaged('a head or progress that does not open') })
          if (q.expected !== st.token) return answer({ result: { ok: false, reason: 'conflict' } })
          // at the expected token the records are those seen before: one not seen was replaced in place
          if (sealedOn.includes(undefined)) return answer({ error: damaged('a head or progress replaced under its token') })
          if (!recordKindFits(q.kind, st.kind)) return answer({ error: refuseRequest(`a ${q.kind} does not fit a ${st.kind} stock`) })
          // the token is the expected one, but no page was read under it: it went away and came back
          // meanwhile, which only an old head put back does
          if (plan.token === undefined || plan.token !== st.token) return answer({ error: new RecordStoreError('failed', 'record store: the stock moved while the commit was prepared; nothing was written') })
          if (plan.damage !== null) return answer({ error: plan.damage })
          // the pages it stands on are those it opened, byte for byte, and no other stands in their range
          const same = await Promise.all(
            plan.replaced.map(async ({ pages, end: to }) => {
              const range = K.bound(PAGE((pages[0] as StoredPage).low), to === null ? ['p', []] : PAGE(to), false, true)
              const [recs, keys] = await Promise.all([req(os.getAll(range)) as Promise<unknown[]>, req(os.getAllKeys(range))])
              return recs.length === pages.length && pages.every((p, i) => lowOf(keys[i] as IDBValidKey) === p.low && samePage(pageRec(recs[i]), p.rec))
            }),
          )
          if (same.includes(false)) return answer({ error: damaged('a page replaced under its token') })
          // the end of a move that leaves no row opened every page there is
          if (endsMove(q) && plan.left === 0 && (await req(os.count(allPages(K)))) !== plan.del.length) return answer({ error: damaged('a page put in under its token') })
        } catch (e) {
          // a record malformed since it was prepared
          if (e instanceof RecordStoreError) return answer({ error: e })
          // a read request failed: the transaction aborts on its own (an error event aborts it)
          return end()
        }
        if (plan.exists !== null) return answer({ result: { ok: false, reason: 'exists', key: plan.exists } })
        if (plan.left > 0) return answer({ error: refuseRequest(`a discard that ends the move leaves no row (at least ${plan.left} would remain)`) })
        version = q.kind === 'write' || q.kind === 'create' || q.kind === 'activate' ? ids.version : legacyToken(f.old as OldRec, { meta: ids.meta })
        writeAll(tx, os, q, ids, blobs, plan, o, end)
      })()
    })

  /** the writes of a commit in order; a write that throws ends the transaction */
  const writeAll = (tx: IDBTransaction, os: IDBObjectStore, q: RecordCommitRequest, ids: Ids, b: Blobs, plan: Plan, o: { issued: number; accepted: number }, end: () => void) => {
    const writes: Array<() => IDBRequest> = []
    if (b.head !== null) writes.push(() => os.put({ layout: LAYOUT, version: ids.version, blob: b.head } as HeadRec, HEAD))
    if (b.lock !== null) writes.push(() => os.put({ version: ids.lock, blob: b.lock, lock: true } as OldRec, OLD))
    if (q.kind === 'create' || q.kind === 'activate') writes.push(() => os.delete(MOVE))
    if (q.kind === 'stage' || q.kind === 'discard') writes.push(() => os.put({ layout: LAYOUT, meta: ids.meta, blob: b.progress } satisfies MoveRec, MOVE))
    for (const [low, rec] of plan.put) writes.push(() => os.put(rec, PAGE(low)))
    for (const low of plan.del) writes.push(() => os.delete(PAGE(low)))
    const at = (n: number): boolean => seams?.atWrite?.({ tx, os, writes: n, last: n === writes.length, lose: retire }) === true
    try {
      for (let i = 0; i < writes.length; i++) {
        if (at(i)) return
        const r = (writes[i] as () => IDBRequest)()
        o.issued++
        r.addEventListener('success', () => {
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

/** a discard without a progress: the move ends, and every page goes */
const endsMove = (q: RecordCommitRequest): boolean => q.kind === 'discard' && q.progress === null

/** a records or a moving stock keeps its rows in pages; an empty or a legacy one has none */
const hasPages = (st: Sound): boolean => st.kind === 'records' || st.kind === 'moving'

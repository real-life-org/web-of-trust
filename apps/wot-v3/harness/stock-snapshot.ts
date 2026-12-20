// Snapshots of a stock the gesture measurement built (harness.html?measure=gestures, gesture-measure.tsx): a
// long build runs once and its result is loaded in seconds afterwards, in a fresh browser profile. A snapshot
// is NDJSON text, one JSON object per line, written and read line by line so that neither side ever holds
// it as one string:
//
//   header   format, version, what built it (app commit, library version, holder codec), the counts of the
//            run and of its stock check, the size of A's state
//   world    the virtual clock, what the run needs to measure on (the contacts, the open messages)
//   mediator the mediator double's keys and the frames it holds per client (several lines: held, sent, last)
//   device   per device kept: its simulated device (vault, keystore, prefs), its seed and how far its
//            entropy ran
//   db       per database of a device kept: its name, version and object stores (key path, indexes)
//   blob     a large binary value of a following row, in parts (base64)
//   rows     rows of one object store, in batches
//   end      the number of lines before it: a snapshot cut short is refused
//
// Rows are exported as IndexedDB holds them: sealed rows stay ciphertext. The keys need nothing more: the
// DEK and the root key are in the vault of the simulated device (sealed under the harness passphrase), and
// the deterministic entropy of a device continues where it stood (loopback.ts `countedEntropy`). Values go
// through a tagged JSON (`encodeValue`): binary data, Date, Map, Set, bigint, undefined and the numbers
// JSON has no word for come back as the same structured-clone values.

import { fakeDevice, type FakeDevice } from '../src/platform/fake'
import { appDbName, holderDbName } from '../src/adapters/rltp'
import { MAX_MSGS, MAX_PEERS } from './gesture-timing'
import { entropyPositionProblem, type EntropyUsed } from './loopback'
import type { MediatorDump } from './mediator-double'

export const SNAPSHOT_FORMAT = 'wot-v3-gesture-stock'
export const SNAPSHOT_VERSION = 2
/** a binary value from this size on goes into blob lines of its own */
export const BLOB_MIN_BYTES = 1 << 20
/** the bytes of one blob line */
export const BLOB_PART_BYTES = 3 * (1 << 20)
/** the largest binary value a snapshot carries (A's sealed state of a stock far beyond 1,000 contacts) */
export const BLOB_MAX_BYTES = 1 << 30
/** the JSON characters a rows line holds about at most (a single larger row is a line of its own) */
const ROWS_LINE_CHARS = 4 * (1 << 20)

// ── values ──────────────────────────────────────────────────────────────────────────────────────────────

export function toBase64(bytes: Uint8Array): string {
  let out = ''
  // String.fromCharCode in slices: one call per byte array would overflow the argument list
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(out)
}

export function fromBase64(text: string): Uint8Array {
  const bin = atob(text)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

const TYPED = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'] as const
type TypedName = (typeof TYPED)[number]
const tagOf = (v: object): string => Object.prototype.toString.call(v).slice(8, -1)

/** a value's bytes, as they lie in memory */
const bytesOf = (v: ArrayBufferView | ArrayBuffer): Uint8Array =>
  v instanceof ArrayBuffer || tagOf(v) === 'ArrayBuffer' ? new Uint8Array(v as ArrayBuffer).slice() : new Uint8Array((v as ArrayBufferView).buffer, (v as ArrayBufferView).byteOffset, (v as ArrayBufferView).byteLength).slice()

/** `large`: takes a binary value of BLOB_MIN_BYTES or more and answers the id it is kept under (the value
 *  then names the id instead of carrying its bytes); without it every value carries its bytes */
export function encodeValue(v: unknown, large?: (bytes: Uint8Array) => number, min = BLOB_MIN_BYTES): unknown {
  const enc = (x: unknown): unknown => {
    if (x === null || typeof x === 'string' || typeof x === 'boolean') return x
    if (x === undefined) return { $: 'undefined' }
    if (typeof x === 'number') return Number.isFinite(x) && !Object.is(x, -0) ? x : { $: 'number', v: Object.is(x, -0) ? '-0' : String(x) }
    if (typeof x === 'bigint') return { $: 'bigint', v: x.toString() }
    if (typeof x !== 'object') throw new Error(`snapshot: a value of type ${typeof x} cannot be exported`)
    const tag = tagOf(x)
    if (tag === 'ArrayBuffer' || (TYPED as readonly string[]).includes(tag) || tag === 'DataView') {
      const bytes = bytesOf(x as ArrayBuffer)
      if (large && bytes.length >= min) return { $: tag, blob: large(bytes) }
      return { $: tag, b: toBase64(bytes) }
    }
    if (tag === 'Date') return { $: 'Date', v: (x as Date).getTime() }
    if (tag === 'Map') return { $: 'Map', v: [...(x as Map<unknown, unknown>)].map(([k, y]) => [enc(k), enc(y)]) }
    if (tag === 'Set') return { $: 'Set', v: [...(x as Set<unknown>)].map(enc) }
    if (Array.isArray(x)) return x.map(enc)
    const proto = Object.getPrototypeOf(x) as unknown
    if (tag !== 'Object' || (proto !== null && Object.getPrototypeOf(proto) !== null)) throw new Error(`snapshot: a value of kind ${tag} cannot be exported (only data a structured clone of JSON, binary, Date, Map and Set)`)
    const out: Record<string, unknown> = {}
    for (const [k, y] of Object.entries(x)) out[k] = enc(y)
    // an object of its own with a key `$` is wrapped, so it is never read as a tag
    return '$' in out ? { $: 'object', v: out } : out
  }
  return enc(v)
}

/** `blob`: the bytes of a large binary value by its id (from the blob lines read before) */
export function decodeValue(v: unknown, blob?: (id: number) => Uint8Array): unknown {
  const dec = (x: unknown): unknown => {
    if (x === null || typeof x !== 'object') return x
    if (Array.isArray(x)) return x.map(dec)
    const o = x as Record<string, unknown>
    if (!('$' in o)) {
      const out: Record<string, unknown> = {}
      for (const [k, y] of Object.entries(o)) out[k] = dec(y)
      return out
    }
    const tag = o.$ as string
    switch (tag) {
      case 'undefined':
        return undefined
      case 'number':
        return Number(o.v)
      case 'bigint':
        return BigInt(o.v as string)
      case 'Date':
        return new Date(o.v as number)
      case 'Map': {
        // a Map holds each key once: a list naming one twice would lose an entry silently
        const pairs = o.v as [unknown, unknown][]
        const m = new Map(pairs.map(([k, y]) => [dec(k), dec(y)]))
        if (m.size !== pairs.length) throw new Error('a Map names a key twice')
        return m
      }
      case 'Set': {
        const items = o.v as unknown[]
        const set = new Set(items.map(dec))
        if (set.size !== items.length) throw new Error('a Set names a value twice')
        return set
      }
      case 'object': {
        const out: Record<string, unknown> = {}
        for (const [k, y] of Object.entries(o.v as Record<string, unknown>)) out[k] = dec(y)
        return out
      }
    }
    let bytes: Uint8Array
    if (typeof o.blob === 'number') {
      if (!blob) throw new Error('snapshot: a value names a blob, and there are none')
      bytes = blob(o.blob)
    } else bytes = fromBase64(o.b as string)
    if (tag === 'ArrayBuffer') return bytes.buffer
    if (tag === 'DataView') return new DataView(bytes.buffer)
    if ((TYPED as readonly string[]).includes(tag)) {
      const C = globalThis[tag as TypedName] as unknown as { new (b: ArrayBuffer): unknown; BYTES_PER_ELEMENT: number }
      return new C(bytes.buffer as ArrayBuffer)
    }
    throw new Error(`snapshot: unknown tag ${tag}`)
  }
  return dec(v)
}

// ── IndexedDB ───────────────────────────────────────────────────────────────────────────────────────────

export interface StoreSchema {
  readonly name: string
  /** the rows the store holds: the reader takes exactly this many */
  readonly rows: number
  readonly keyPath: string | string[] | null
  readonly autoIncrement: boolean
  readonly indexes: readonly { readonly name: string; readonly keyPath: string | string[]; readonly unique: boolean; readonly multiEntry: boolean }[]
}

export interface DbSchema {
  readonly name: string
  readonly version: number
  readonly stores: readonly StoreSchema[]
}

/** opens an existing database without changing it; refuses one that is not there */
function openExisting(idb: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let created = false
    const r = idb.open(name)
    r.onupgradeneeded = () => {
      created = true
      r.transaction?.abort()
    }
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(created ? new Error(`snapshot: no database ${name}`) : (r.error ?? new Error(`snapshot: cannot open ${name}`)))
    r.onblocked = () => reject(new Error(`snapshot: opening ${name} is blocked`))
  })
}

async function schemaOf(db: IDBDatabase): Promise<DbSchema> {
  const names = [...db.objectStoreNames]
  if (names.length === 0) return { name: db.name, version: db.version, stores: [] }
  const tx = db.transaction(names, 'readonly')
  const shapes = names.map((n) => {
    const s = tx.objectStore(n)
    return {
      name: n,
      keyPath: s.keyPath as string | string[] | null,
      autoIncrement: s.autoIncrement,
      indexes: [...s.indexNames].map((i) => {
        const x = s.index(i)
        return { name: i, keyPath: x.keyPath as string | string[], unique: x.unique, multiEntry: x.multiEntry }
      }),
      count: tx.objectStore(n).count(),
    }
  })
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('snapshot: reading the schema failed'))
  })
  return { name: db.name, version: db.version, stores: shapes.map(({ count, ...x }) => ({ ...x, rows: count.result })) }
}

/** up to `max` rows of a store from the `skip`th on, in one transaction (the cursor advanced past the
 *  rows read before: no key range, so any factory's own realm serves) */
function readBatch(db: IDBDatabase, store: string, skip: number, max: number): Promise<{ rows: [IDBValidKey, unknown][]; more: boolean }> {
  return new Promise((resolve, reject) => {
    const rows: [IDBValidKey, unknown][] = []
    const tx = db.transaction(store, 'readonly')
    const r = tx.objectStore(store).openCursor()
    let more = false
    let skipped = skip === 0
    r.onsuccess = () => {
      const c = r.result
      if (!c) return
      if (!skipped) {
        skipped = true
        c.advance(skip)
        return
      }
      if (rows.length >= max) {
        more = true
        return
      }
      rows.push([c.primaryKey, c.value])
      c.continue()
    }
    r.onerror = () => reject(r.error ?? new Error(`snapshot: reading ${store} failed`))
    tx.oncomplete = () => resolve({ rows, more })
    tx.onerror = () => reject(tx.error ?? new Error(`snapshot: reading ${store} failed`))
  })
}

// ── the stock the lines describe ─────────────────────────────────────────────────────────────────────────

/** the times a gesture is measured, and so the contacts the gestures go to */
export const RUNS = 5
/** the messages A writes to each offline contact */
export const PENDING_MSGS = 3
/** the seed of A, and of the `i`th phone A meets */
export const SEED_A = 31
export const peerSeed = (i: number) => 100 + i * 7

/** what a snapshot keeps of the run beyond the devices */
export interface StockMeta {
  /** each contact of A in the order met: its id at A, whether it went offline, its seed */
  readonly peers: readonly { readonly index: number; readonly id: string; readonly offline: boolean; readonly seed: number }[]
  /** the ids of the messages A wrote while their recipients were offline */
  readonly open: readonly string[]
  /** A's seed */
  readonly seedA: number
}

/** the contacts of A the gestures go to: the online ones first, at most RUNS */
export const targetsOf = <P extends { offline: boolean }>(peers: readonly P[]): P[] => [...peers.filter((p) => !p.offline), ...peers.filter((p) => p.offline)].slice(0, RUNS)

/** the phones a snapshot keeps besides A, by index: the contacts the gestures go to that are online */
export const keptIndices = (peers: StockMeta['peers']): number[] => targetsOf(peers).filter((p) => !p.offline).map((p) => p.index)

/** what the stock check counts on A (gesture-measure.tsx `checkStock`) */
export interface StockCounts {
  readonly contacts: number
  readonly conversations: number
  readonly openOut: number
  readonly pendingOut: number | null
}

/** the counts the stock check finds on a stock of these counts: every contact a conversation, the messages
 *  written to the offline contacts open, and the sync reading a status for each of them */
export const expectedCounts = (c: { peers: number; pending: number }): StockCounts => ({ contacts: c.peers, conversations: c.peers, openOut: c.pending * PENDING_MSGS, pendingOut: c.pending * PENDING_MSGS })

/** one session that built (part of) a stock: from `from` to `to` contacts */
export interface StockSession {
  readonly from: number
  readonly to: number
  readonly at: string
  readonly build: string
  readonly lib: string
  readonly ms: number
}

// ── the lines ───────────────────────────────────────────────────────────────────────────────────────────

export interface SnapshotHeader {
  readonly kind: 'header'
  readonly format: typeof SNAPSHOT_FORMAT
  readonly version: number
  /** the app commit the stock was built with, as the served harness build names it */
  readonly build: string
  /** the library version, as the served harness build names it */
  readonly lib: string
  /** the holder codec of the library that built the stock */
  readonly codec: number
  readonly peers: number
  readonly msgs: number
  readonly pending: number
  /** what the stock check counted on A before the export (`expectedCounts` of the counts above) */
  readonly check: StockCounts
  /** the bytes of the JSON text of A's holder state (UTF-8), from its sealed row (`sealedStateBytes`) */
  readonly stateBytes: number
  /** how long the sessions that built the stock took together (ms) */
  readonly setupMs: number
  /** the sessions that built it, in order: from 0 contacts to `peers` */
  readonly sessions: readonly StockSession[]
  readonly at: string
  readonly userAgent: string
}

/** One device a snapshot keeps: the simulated device, the entropy's position, its databases. */
export interface SnapshotDevice {
  readonly owner: string
  readonly seed: number
  readonly entropy: EntropyUsed
  readonly device: FakeDevice
  readonly idb: IDBFactory
  /** the names of its databases, as the device's factory names them */
  readonly databases: readonly string[]
}

export interface SnapshotWorld {
  /** the virtual clock */
  readonly clock: number
  readonly mediator: MediatorDump
  readonly meta: StockMeta
}

/** The bytes of the JSON text of the holder state in the holder database `name` of `idb`: its sealed row
 *  (src/adapters/rltp/store-idb.ts: store `holder`, key `state`, `{ version, blob: { iv, ct } }`) holds the
 *  AES-GCM ciphertext, which is the UTF-8 text and a 16-byte tag. Read from the database, not from a probe:
 *  a built stock and a restored one are measured alike. */
export async function sealedStateBytes(idb: IDBFactory, name: string): Promise<number> {
  const db = await openExisting(idb, name)
  try {
    const row = await new Promise<unknown>((resolve, reject) => {
      const r = db.transaction('holder', 'readonly').objectStore('holder').get('state')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error ?? new Error('snapshot: reading the holder state failed'))
    })
    const ct = (row as { blob?: { ct?: unknown } } | undefined)?.blob?.ct
    if (!ArrayBuffer.isView(ct) || ct.byteLength < 16) throw new Error(`the holder database ${name} holds no sealed state`)
    return ct.byteLength - 16
  } finally {
    db.close()
  }
}

const deviceLine = (d: SnapshotDevice) => ({
  kind: 'device',
  owner: d.owner,
  seed: d.seed,
  entropy: d.entropy,
  vault: encodeValue({ vaults: d.device.vault.stores.vaults, meta: d.device.vault.stores.meta }),
  keystore: encodeValue(d.device.keystore),
  prefs: encodeValue(d.device.prefs),
  databases: d.databases,
})

/** The snapshot, line by line (each without its newline). Every database is read when its turn comes, in
 *  batches of rows: at no time is more than one batch (or one large value) held as text. The devices and
 *  the mediator must be at rest and their databases closed or idle. */
export async function* snapshotLines(
  header: Omit<SnapshotHeader, 'kind' | 'format' | 'version'>,
  world: SnapshotWorld,
  devices: readonly SnapshotDevice[],
  /** from which size a binary value goes into blob lines, and the bytes of one blob line (the defaults;
   *  smaller ones make a small stock carry blobs, for tests) */
  blobs: { min: number; part: number } = { min: BLOB_MIN_BYTES, part: BLOB_PART_BYTES },
): AsyncGenerator<string> {
  let n = 0
  const line = (o: unknown) => {
    n++
    return JSON.stringify(o)
  }
  yield line({ kind: 'header', format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, ...header })
  yield line({ kind: 'world', clock: world.clock, meta: world.meta })
  const m = world.mediator
  yield line({ kind: 'mediator', xSecret: toBase64(m.xSecret), oldSecrets: m.oldSecrets.map(toBase64), last: m.last })
  for (const [did, frames] of m.held) yield line({ kind: 'mediator.held', did, frames })
  for (let i = 0; i < m.sent.length; i += 1000) yield line({ kind: 'mediator.sent', items: m.sent.slice(i, i + 1000) })
  let blobCount = 0
  for (const d of devices) {
    yield line(deviceLine(d))
    for (const name of d.databases) {
      const db = await openExisting(d.idb, name)
      try {
        // the name as the device's factory names it (a scoped factory's database carries its prefix)
        const schema = { ...(await schemaOf(db)), name }
        yield line({ kind: 'db', owner: d.owner, ...schema })
        for (const s of schema.stores) {
          let skip = 0
          for (;;) {
            const batch = await readBatch(db, s.name, skip, 256)
            // rows into lines of about ROWS_LINE_CHARS; a large binary value first into blob lines
            let rows: unknown[] = []
            let chars = 0
            const pending: string[] = []
            for (const [key, value] of batch.rows) {
              const large: { id: number; bytes: Uint8Array }[] = []
              const take = (bytes: Uint8Array) => {
                const id = blobCount++
                large.push({ id, bytes })
                return id
              }
              const row = [encodeValue(key, take, blobs.min), encodeValue(value, take, blobs.min)]
              for (const b of large)
                for (let at = 0; at < b.bytes.length; at += blobs.part)
                  pending.push(line({ kind: 'blob', id: b.id, len: b.bytes.length, at, b: toBase64(b.bytes.subarray(at, at + blobs.part)) }))
              const size = JSON.stringify(row).length
              if (rows.length > 0 && chars + size > ROWS_LINE_CHARS) {
                yield line({ kind: 'rows', owner: d.owner, db: name, store: s.name, rows })
                rows = []
                chars = 0
              }
              for (const p of pending.splice(0)) yield p
              rows.push(row)
              chars += size
            }
            if (rows.length > 0) yield line({ kind: 'rows', owner: d.owner, db: name, store: s.name, rows })
            if (!batch.more || batch.rows.length === 0) break
            skip += batch.rows.length
          }
        }
      } finally {
        db.close()
      }
    }
  }
  yield JSON.stringify({ kind: 'end', lines: n })
}

// ── checking: one place for every rule a snapshot must meet ─────────────────────────────────────────────

/** a snapshot refused, with the reason */
export class SnapshotError extends Error {
  constructor(reason: string) {
    super(`snapshot: ${reason}`)
    this.name = 'SnapshotError'
  }
}
const refuse = (reason: string): never => {
  throw new SnapshotError(reason)
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const wholeIn = (x: unknown, min: number, max: number): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= min && x <= max
const str = (x: unknown): x is string => typeof x === 'string'
const field = (o: Record<string, unknown>, k: string, where: string): unknown => (k in o ? o[k] : refuse(`${where} has no ${k}`))
const whole = (o: Record<string, unknown>, k: string, min: number, max: number, where: string): number => {
  const v = field(o, k, where)
  return wholeIn(v, min, max) ? v : refuse(`${where}: ${k} ${JSON.stringify(v)} is no whole number from ${min} to ${max}`)
}
const text = (o: Record<string, unknown>, k: string, where: string): string => {
  const v = field(o, k, where)
  return str(v) ? v : refuse(`${where}: ${k} is no text`)
}
const sameCounts = (a: StockCounts, b: StockCounts) => a.contacts === b.contacts && a.conversations === b.conversations && a.openOut === b.openOut && a.pendingOut === b.pendingOut
export const countsText = (c: StockCounts) => `${c.contacts} contacts, ${c.conversations} conversations, ${c.openOut} open, sync reads ${c.pendingOut ?? 'none'}`

/** The header against the library of this page and against itself: format and version this page's; a
 *  stock of an older holder codec is fine (the library migrates it when A opens, with a note), one of a
 *  newer codec refused; counts within bounds; the stock check's counts complete and the ones the counts
 *  give; the sessions contiguous from 0 to `peers`, their times adding up. */
export function checkHeader(h: unknown, codec: number): { header: SnapshotHeader; note: string | null } {
  if (!isObject(h) || h.kind !== 'header' || h.format !== SNAPSHOT_FORMAT) return refuse('it does not start with a header of a gesture measurement stock')
  if (h.version !== SNAPSHOT_VERSION) return refuse(`format version ${JSON.stringify(h.version)}, this page reads version ${SNAPSHOT_VERSION}`)
  const c = whole(h, 'codec', 1, Number.MAX_SAFE_INTEGER, 'the header')
  if (c > codec) refuse(`the stock was built at holder codec ${c}, newer than this library's ${codec}: it cannot be opened here; build the stock again with this version`)
  const peers = whole(h, 'peers', 1, MAX_PEERS, 'the header')
  whole(h, 'msgs', 0, MAX_MSGS, 'the header')
  const pending = whole(h, 'pending', 0, peers, 'the header')
  for (const k of ['build', 'lib', 'at', 'userAgent']) text(h, k, 'the header')
  whole(h, 'stateBytes', 1, Number.MAX_SAFE_INTEGER, 'the header')
  const setupMs = field(h, 'setupMs', 'the header')
  if (typeof setupMs !== 'number' || !Number.isFinite(setupMs) || setupMs < 0) refuse(`the header: setupMs ${JSON.stringify(setupMs)} is no duration`)
  const check = field(h, 'check', 'the header')
  if (!isObject(check)) return refuse('the header: check is no object')
  const found: StockCounts = {
    contacts: whole(check, 'contacts', 0, MAX_PEERS, 'the header\'s check'),
    conversations: whole(check, 'conversations', 0, MAX_PEERS, 'the header\'s check'),
    openOut: whole(check, 'openOut', 0, MAX_PEERS * PENDING_MSGS, 'the header\'s check'),
    pendingOut: check.pendingOut === null ? null : whole(check, 'pendingOut', 0, MAX_PEERS * PENDING_MSGS, 'the header\'s check'),
  }
  const want = expectedCounts({ peers, pending })
  if (!sameCounts(found, want)) refuse(`the header's check (${countsText(found)}) is not what ${peers} contacts with ${pending} offline give (${countsText(want)})`)
  const sessions = field(h, 'sessions', 'the header')
  if (!Array.isArray(sessions) || sessions.length < 1 || sessions.length > MAX_PEERS) return refuse('the header: sessions is no list of 1 or more')
  let at = 0
  let total = 0
  for (const [i, x] of sessions.entries()) {
    if (!isObject(x)) return refuse(`the header: session ${i + 1} is no object`)
    const where = `the header's session ${i + 1}`
    const from = whole(x, 'from', 0, MAX_PEERS, where)
    const to = whole(x, 'to', 1, MAX_PEERS, where)
    if (from !== at || to <= from) refuse(`${where} goes from ${from} to ${to}, expected from ${at} on`)
    for (const k of ['at', 'build', 'lib']) text(x, k, where)
    const ms = field(x, 'ms', where)
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) refuse(`${where}: ms is no duration`)
    total += ms as number
    at = to
  }
  if (at !== peers) refuse(`the header's sessions end at ${at} contacts, the header says ${peers}`)
  if (Math.abs(total - (setupMs as number)) > 1) refuse(`the header's sessions take ${Math.round(total)} ms together, its setupMs ${Math.round(setupMs as number)}`)
  return { header: h as unknown as SnapshotHeader, note: c < codec ? `the stock was built at holder codec ${c}; the library (codec ${codec}) migrated it when A opened` : null }
}

/** The world line's meta against the header: one entry per contact in the order met, its seed the one it
 *  was made with, the first `pending` offline and no other, the open messages exactly the ones written to
 *  them, all ids distinct. */
function checkMeta(x: unknown, h: SnapshotHeader): StockMeta {
  if (!isObject(x)) return refuse('the world has no meta')
  const peers = field(x, 'peers', 'the world')
  if (!Array.isArray(peers)) return refuse('the world: peers is no list')
  if (peers.length !== h.peers) refuse(`the world lists ${peers.length} contacts, the header ${h.peers}`)
  const ids = new Set<string>()
  const out: StockMeta['peers'][number][] = []
  for (const [i, p] of peers.entries()) {
    if (!isObject(p)) return refuse(`the world: contact ${i} is no object`)
    const where = `the world's contact ${i}`
    if (whole(p, 'index', 0, MAX_PEERS, where) !== i) refuse(`${where} has index ${String(p.index)}`)
    const id = text(p, 'id', where)
    if (id === '' || ids.has(id)) refuse(`${where}: id ${JSON.stringify(id)} is empty or named twice`)
    ids.add(id)
    if (whole(p, 'seed', 0, Number.MAX_SAFE_INTEGER, where) !== peerSeed(i)) refuse(`${where} has seed ${String(p.seed)}, made with ${peerSeed(i)}`)
    const offline = field(p, 'offline', where)
    if (offline !== i < h.pending) refuse(`${where} is ${offline === true ? 'offline' : 'online'}; the header names the first ${h.pending} offline`)
    out.push({ index: i, id, offline: offline as boolean, seed: peerSeed(i) })
  }
  const open = field(x, 'open', 'the world')
  if (!Array.isArray(open) || open.length !== h.pending * PENDING_MSGS) refuse(`the world lists ${Array.isArray(open) ? open.length : 'no'} open messages, ${h.pending} offline contacts were written ${h.pending * PENDING_MSGS}`)
  const openIds = new Set<string>()
  for (const m of open as unknown[]) {
    if (!str(m) || m === '' || openIds.has(m)) refuse(`the world: open message ${JSON.stringify(m)} is empty or named twice`)
    openIds.add(m as string)
  }
  if (field(x, 'seedA', 'the world') !== SEED_A) refuse(`the world: A's seed ${String(x.seedA)}, made with ${SEED_A}`)
  return { peers: out, open: [...openIds], seedA: SEED_A }
}

/** a device's owner as the snapshot must name it: A, then the kept phones in the order met */
const ownersOf = (meta: StockMeta): string[] => ['A', ...keptIndices(meta.peers).map((i) => `P${i}`)]

/** The key a value holds at a key path, as IndexedDB extracts it: the value itself for '', a property chain
 *  for 'a.b', a list of those for an array key path. */
function inlineKey(v: unknown, keyPath: string | string[]): { found: boolean; key?: unknown } {
  const at = (path: string): { found: boolean; key?: unknown } => {
    let x: unknown = v
    if (path === '') return { found: true, key: x }
    for (const part of path.split('.')) {
      if (x === null || typeof x !== 'object' || !(part in x)) return { found: false }
      x = (x as Record<string, unknown>)[part]
    }
    return { found: true, key: x }
  }
  if (!Array.isArray(keyPath)) return at(keyPath)
  const parts = keyPath.map(at)
  return parts.every((p) => p.found) ? { found: true, key: parts.map((p) => p.key) } : { found: false }
}

/** What the reader restored, every part checked. */
export interface Restored {
  readonly header: SnapshotHeader
  readonly note: string | null
  readonly clock: number
  readonly mediator: MediatorDump
  readonly meta: StockMeta
  readonly devices: readonly SnapshotDevice[]
}

/** The one entrance of a snapshot, for every use of it (load and grow alike): reads it line by line, `push`
 *  each line in order, then `end()`. Every rule a snapshot must meet is checked here, on its arrival and
 *  across lines: the header against the library and itself, the world against the header, the mediator,
 *  the devices (exactly A and the kept phones, in order; their seeds, entropy positions, vaults and the
 *  databases their identity writes), each database with exactly its declared rows per store, each blob
 *  complete (its parts in order, each of the size the declared length gives) and used by exactly one row,
 *  no section missing, twice or out of order, no unknown line, and the end line's count. Each database is
 *  restored into the factory `idbFor(owner)` gives (it must not exist there yet) as its rows arrive. A line
 *  that breaks a rule rejects its push with a SnapshotError; the reader then closes what it opened and
 *  takes nothing more (`dispose` does the same from outside). Nothing in a line drives a loop beyond the
 *  line's own size or a bound checked before. */
export function snapshotReader(opts: { codec: number; idbFor: (owner: string) => IDBFactory }) {
  type Stage = 'header' | 'world' | 'mediator' | 'mediator.held' | 'mediator.sent' | 'devices' | 'ended' | 'failed'
  let stage: Stage = 'header'
  let n = 0
  let header: SnapshotHeader | null = null
  let note: string | null = null
  let world: { clock: number; meta: StockMeta } | null = null
  let owners: string[] = []
  let mediator: { xSecret: Uint8Array; oldSecrets: Uint8Array[]; last: [string, string][]; held: [string, [string, string][]][]; sent: { did: string; data: string }[] } | null = null
  const heldDids = new Set<string>()
  const devices: (SnapshotDevice & { pendingDbs: string[] })[] = []
  /** the database the rows go to now, with the rows each store still owes */
  let open: { owner: string; name: string; db: IDBDatabase; idb: IDBFactory; owed: Map<string, number>; declared: Map<string, number>; keyPaths: Map<string, StoreSchema['keyPath']> } | null = null
  /** blobs: the one being filled, and the complete ones not yet used by a row */
  let filling: { id: number; bytes: Uint8Array; at: number; part: number } | null = null
  const complete = new Map<number, Uint8Array>()
  let nextBlob = 0

  /** a database ends: every store got its declared rows, and the database itself holds exactly that many
   *  (counted in it, not only in the lines read) */
  const closeDb = async () => {
    if (!open) return
    const o = open
    for (const [store, owed] of o.owed) if (owed !== 0) refuse(`${o.owner}'s ${o.name}: store ${store} has ${owed} rows fewer than declared`)
    const stores = [...o.declared.keys()]
    if (stores.length > 0) {
      const tx = o.db.transaction(stores, 'readonly')
      const counts = stores.map((n) => tx.objectStore(n).count())
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(new SnapshotError(`${o.name}: its rows cannot be counted (${tx.error?.message ?? 'error'})`))
      })
      for (const [k, n] of stores.entries())
        if (counts[k]!.result !== o.declared.get(n)) refuse(`${o.owner}'s ${o.name}: store ${n} holds ${counts[k]!.result} rows after the restore, ${o.declared.get(n)} were declared`)
    }
    o.db.close()
    open = null
  }
  /** a section ends: the database it restored is complete, and no blob is unfinished or unused */
  const closeSection = async () => {
    if (filling) refuse(`blob ${filling.id} is incomplete: ${filling.at} of ${filling.bytes.length} bytes`)
    if (complete.size > 0) refuse(`blob ${[...complete.keys()][0]} is used by no row`)
    await closeDb()
  }
  const closeDevice = async () => {
    await closeSection()
    const d = devices[devices.length - 1]
    if (d && d.pendingDbs.length > 0) refuse(`${d.owner}'s database ${d.pendingDbs[0]} is missing`)
  }
  const dispose = () => {
    try {
      open?.db.close()
    } catch {
      // closing a connection never matters more than the reason the reader stopped
    }
    open = null
    if (stage !== 'ended') stage = 'failed'
  }
  const create = (idb: IDBFactory, schema: DbSchema): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      let fresh = false
      const r = idb.open(schema.name, schema.version)
      r.onupgradeneeded = () => {
        fresh = r.result.objectStoreNames.length === 0
        try {
          for (const s of schema.stores) {
            const os = r.result.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement })
            for (const i of s.indexes) os.createIndex(i.name, i.keyPath, { unique: i.unique, multiEntry: i.multiEntry })
          }
        } catch (e) {
          r.transaction?.abort()
          reject(new SnapshotError(`${schema.name}: its stores cannot be made (${e instanceof Error ? e.message : String(e)})`))
        }
      }
      r.onsuccess = () => {
        if (!fresh) {
          r.result.close()
          reject(new SnapshotError(`the database ${schema.name} exists already`))
        } else resolve(r.result)
      }
      r.onerror = () => reject(r.error ?? new SnapshotError(`cannot make ${schema.name}`))
      r.onblocked = () => reject(new SnapshotError(`making ${schema.name} is blocked`))
    })
  const checkSchema = (o: Record<string, unknown>, d: (typeof devices)[number]): DbSchema => {
    const name = text(o, 'name', 'a db line')
    if (d.pendingDbs[0] !== name) refuse(`${d.owner}: database ${name} where ${d.pendingDbs[0] ?? 'none'} was due`)
    const version = whole(o, 'version', 1, 2 ** 31, `${name}`)
    const stores = field(o, 'stores', name)
    if (!Array.isArray(stores) || stores.length > 64) return refuse(`${name}: stores is no list`)
    const names = new Set<string>()
    const keyPath = (k: unknown) => k === null || str(k) || (Array.isArray(k) && k.every(str))
    const out: StoreSchema[] = stores.map((s, i) => {
      if (!isObject(s)) return refuse(`${name}: store ${i} is no object`)
      const sn = text(s, 'name', `${name}'s store ${i}`)
      if (names.has(sn)) refuse(`${name}: store ${sn} twice`)
      names.add(sn)
      if (!keyPath(s.keyPath) || typeof s.autoIncrement !== 'boolean' || !Array.isArray(s.indexes) || s.indexes.length > 64) refuse(`${name}'s store ${sn}: key path, autoIncrement or indexes malformed`)
      const indexes = (s.indexes as unknown[]).map((x) => (isObject(x) && str(x.name) && keyPath(x.keyPath) && x.keyPath !== null && typeof x.unique === 'boolean' && typeof x.multiEntry === 'boolean' ? (x as unknown as StoreSchema['indexes'][number]) : refuse(`${name}'s store ${sn}: an index is malformed`)))
      return { name: sn, rows: whole(s, 'rows', 0, Number.MAX_SAFE_INTEGER, `${name}'s store ${sn}`), keyPath: s.keyPath as StoreSchema['keyPath'], autoIncrement: s.autoIncrement as boolean, indexes }
    })
    return { name, version, stores: out }
  }
  const checkDevice = (o: Record<string, unknown>): SnapshotDevice & { pendingDbs: string[] } => {
    const owner = text(o, 'owner', 'a device line')
    const due = owners[devices.length]
    if (owner !== due) refuse(`device ${owner} where ${due ?? 'no more devices'} was due (A, then the contacts the gestures go to that are online, in the order met)`)
    const index = owner === 'A' ? null : Number(owner.slice(1))
    const seed = whole(o, 'seed', 0, Number.MAX_SAFE_INTEGER, `device ${owner}`)
    if (seed !== (index === null ? SEED_A : peerSeed(index))) refuse(`device ${owner} has seed ${seed}, made with ${index === null ? SEED_A : peerSeed(index)}`)
    const e = field(o, 'entropy', `device ${owner}`)
    if (!isObject(e)) return refuse(`device ${owner}: entropy is no object`)
    for (const k of ['identity', 'platform'] as const) {
      const p = entropyPositionProblem(field(e, k, `device ${owner}'s entropy`))
      if (p) refuse(`device ${owner}'s entropy ${k}: ${p}`)
    }
    const device = fakeDevice()
    let vault: unknown, keystore: unknown, prefs: unknown
    try {
      vault = decodeValue(field(o, 'vault', `device ${owner}`))
      keystore = decodeValue(field(o, 'keystore', `device ${owner}`))
      prefs = decodeValue(field(o, 'prefs', `device ${owner}`))
    } catch (x) {
      return refuse(`device ${owner}: ${x instanceof Error ? x.message : String(x)}`)
    }
    if (!isObject(vault) || !(vault.vaults instanceof Map) || !(vault.meta instanceof Map)) return refuse(`device ${owner}: the vault is malformed`)
    if (!(keystore instanceof Map) || ![...keystore].every(([k, v]) => str(k) && v instanceof Uint8Array)) return refuse(`device ${owner}: the keystore is malformed`)
    if (!(prefs instanceof Map) || ![...prefs].every(([k, v]) => str(k) && str(v))) return refuse(`device ${owner}: the prefs are malformed`)
    const ns = vault.meta.get('active')
    if (!str(ns) || !/^n[0-9a-f]{16}$/.test(ns) || !vault.vaults.has(ns)) return refuse(`device ${owner}: the vault names no active identity it holds`)
    const twin = devices.find((d) => d.databases[0] === holderDbName(ns))
    if (twin) refuse(`device ${owner} has the identity of device ${twin.owner}`)
    for (const [k, v] of vault.vaults) device.vault.stores.vaults.set(k as string, v)
    for (const [k, v] of vault.meta) device.vault.stores.meta.set(k as string, v)
    for (const [k, v] of keystore) device.keystore.set(k, v)
    for (const [k, v] of prefs) device.prefs.set(k, v)
    const databases = [holderDbName(ns), appDbName(ns)]
    const listed = field(o, 'databases', `device ${owner}`)
    if (!Array.isArray(listed) || listed.length !== 2 || listed[0] !== databases[0] || listed[1] !== databases[1]) refuse(`device ${owner}: its databases are not the two its identity writes (${databases.join(', ')})`)
    return { owner, seed, entropy: { identity: e.identity as number, platform: e.platform as number }, device, idb: opts.idbFor(owner), databases, pendingDbs: [...databases] }
  }
  const take = (id: number): Uint8Array => {
    const b = complete.get(id)
    if (!b) return refuse(filling?.id === id ? `blob ${id} is used before it is complete` : `blob ${id} is used by a row but was not given, or is used twice`)
    complete.delete(id)
    return b
  }

  const step = async (o: Record<string, unknown>): Promise<void> => {
    const kind = o.kind
    if (kind !== 'blob' && filling) refuse(`blob ${filling.id} is incomplete: ${filling.at} of ${filling.bytes.length} bytes, then a ${String(kind)} line`)
    switch (kind) {
      case 'header': {
        if (stage !== 'header') refuse('a second header')
        const h = checkHeader(o, opts.codec)
        header = h.header
        note = h.note
        stage = 'world'
        return
      }
      case 'world': {
        if (stage !== 'world') refuse(stage === 'header' ? 'no header before the world' : 'a second world, or one out of order')
        const clock = whole(o, 'clock', 0, Number.MAX_SAFE_INTEGER, 'the world')
        const meta = checkMeta(o.meta, header!)
        world = { clock, meta }
        owners = ownersOf(meta)
        stage = 'mediator'
        return
      }
      case 'mediator': {
        if (stage !== 'mediator') refuse('the mediator out of order, or twice')
        const key = (x: unknown, what: string) => {
          if (!str(x)) return refuse(`the mediator: ${what} is no text`)
          let b: Uint8Array
          try {
            b = fromBase64(x)
          } catch {
            return refuse(`the mediator: ${what} is no base64`)
          }
          return b.length === 32 ? b : refuse(`the mediator: ${what} is no 32-byte key`)
        }
        const olds = field(o, 'oldSecrets', 'the mediator')
        const last = field(o, 'last', 'the mediator')
        if (!Array.isArray(olds) || olds.length > 1000) return refuse('the mediator: oldSecrets is no list')
        if (!Array.isArray(last) || !last.every((x) => Array.isArray(x) && x.length === 2 && str(x[0]) && str(x[1]))) return refuse('the mediator: last is malformed')
        if (new Set(last.map((x) => (x as string[])[0])).size !== last.length) refuse('the mediator: last names a client twice')
        mediator = { xSecret: key(o.xSecret, 'xSecret'), oldSecrets: olds.map((x, i) => key(x, `old secret ${i}`)), last: last as [string, string][], held: [], sent: [] }
        stage = 'mediator.held'
        return
      }
      case 'mediator.held': {
        if (stage !== 'mediator.held') refuse('mediator frames out of order')
        const did = text(o, 'did', 'mediator frames')
        if (heldDids.has(did)) refuse(`the mediator's frames for ${did} twice`)
        heldDids.add(did)
        const frames = field(o, 'frames', 'mediator frames')
        if (!Array.isArray(frames) || !frames.every((x) => Array.isArray(x) && x.length === 2 && str(x[0]) && str(x[1]))) return refuse(`the mediator's frames for ${did} are malformed`)
        if (new Set(frames.map((x) => (x as string[])[0])).size !== frames.length) refuse(`the mediator's frames for ${did} name a frame twice`)
        mediator!.held.push([did, frames as [string, string][]])
        return
      }
      case 'mediator.sent': {
        if (stage !== 'mediator.held' && stage !== 'mediator.sent') refuse('mediator acks out of order')
        stage = 'mediator.sent'
        const items = field(o, 'items', 'mediator acks')
        if (!Array.isArray(items) || !items.every((x) => isObject(x) && str(x.did) && str(x.data))) return refuse('the mediator acks are malformed')
        mediator!.sent.push(...(items as { did: string; data: string }[]).map((x) => ({ did: x.did, data: x.data })))
        return
      }
      case 'device': {
        if (stage !== 'mediator.held' && stage !== 'mediator.sent' && stage !== 'devices') refuse('a device before the mediator')
        if (stage === 'devices') await closeDevice()
        stage = 'devices'
        devices.push(checkDevice(o))
        return
      }
      case 'db': {
        if (stage !== 'devices') refuse('a database before its device')
        await closeSection()
        const d = devices[devices.length - 1]!
        if (o.owner !== d.owner) refuse(`a database of ${String(o.owner)} under device ${d.owner}`)
        const schema = checkSchema(o, d)
        d.pendingDbs.shift()
        open = {
          owner: d.owner,
          name: schema.name,
          db: await create(d.idb, schema),
          idb: d.idb,
          owed: new Map(schema.stores.map((s) => [s.name, s.rows])),
          declared: new Map(schema.stores.map((s) => [s.name, s.rows])),
          keyPaths: new Map(schema.stores.map((s) => [s.name, s.keyPath])),
        }
        return
      }
      case 'blob': {
        if (stage !== 'devices' || !open) refuse('a blob outside a database')
        const id = whole(o, 'id', 0, Number.MAX_SAFE_INTEGER, 'a blob')
        const len = whole(o, 'len', 1, BLOB_MAX_BYTES, `blob ${id}`)
        const at = whole(o, 'at', 0, len - 1, `blob ${id}`)
        const b = field(o, 'b', `blob ${id}`)
        // the base64 of at most one part: checked before it is decoded
        if (!str(b) || b.length > Math.ceil(BLOB_PART_BYTES / 3) * 4) return refuse(`blob ${id} part at byte ${at} is no base64 of at most ${BLOB_PART_BYTES} bytes`)
        let part: Uint8Array
        try {
          part = fromBase64(b)
        } catch {
          return refuse(`blob ${id} part at byte ${at} is no base64`)
        }
        if (!filling) {
          if (id !== nextBlob) refuse(`blob ${id} where blob ${nextBlob} was due (given twice, or out of order)`)
          if (at !== 0) refuse(`blob ${id} starts at byte ${at}`)
          // the first part sets the size of every part but the last
          if (part.length === 0 || part.length > len) refuse(`blob ${id}'s first part has ${part.length} bytes of ${len}`)
          filling = { id, bytes: new Uint8Array(len), at: 0, part: part.length }
          nextBlob++
        } else {
          if (id !== filling.id) refuse(`blob ${filling.id} is incomplete: ${filling.at} of ${filling.bytes.length} bytes, then a part of blob ${id}`)
          if (len !== filling.bytes.length || at !== filling.at) refuse(`blob ${id} part at byte ${at} (length ${len}) where blob ${filling.id} continues at byte ${filling.at} (length ${filling.bytes.length})`)
          const due = Math.min(filling.part, len - at)
          if (part.length !== due) refuse(`blob ${id} part at byte ${at} has ${part.length} bytes, ${due} were due`)
        }
        filling!.bytes.set(part, at)
        filling!.at += part.length
        if (filling!.at === len) {
          complete.set(id, filling!.bytes)
          filling = null
        }
        return
      }
      case 'rows': {
        if (stage !== 'devices' || !open || open.owner !== o.owner || open.name !== o.db) refuse(`rows of ${String(o.db)} outside its database`)
        const store = text(o, 'store', 'rows')
        const owed = open!.owed.get(store)
        if (owed === undefined) return refuse(`rows of a store ${store} ${open!.name} does not have`)
        const rows = field(o, 'rows', 'rows')
        if (!Array.isArray(rows) || rows.length === 0 || !rows.every((r) => Array.isArray(r) && r.length === 2)) return refuse(`rows of ${store} are malformed`)
        if (rows.length > owed) refuse(`${open!.name}: store ${store} has more rows than declared`)
        let decoded: (readonly [unknown, unknown])[]
        try {
          decoded = (rows as [unknown, unknown][]).map(([k, v]) => [decodeValue(k, take), decodeValue(v, take)] as const)
        } catch (x) {
          return refuse(x instanceof SnapshotError ? x.message.replace(/^snapshot: /, '') : `rows of ${store}: ${x instanceof Error ? x.message : String(x)}`)
        }
        const { db, idb, name: dbName } = open!
        const keyPath = open!.keyPaths.get(store) ?? null
        const keyText = (k: unknown) => {
          const t = JSON.stringify(encodeValue(k))
          return t.length > 80 ? `${t.slice(0, 77)}...` : t
        }
        // an in-line key (key path) must be the key the row was exported under, compared as IndexedDB
        // compares keys (the target factory's own cmp: binary, arrays, dates, numbers apart from strings, 0
        // and -0 alike); the row is then written under it
        if (keyPath !== null)
          for (const [k, v] of decoded) {
            const inline = inlineKey(v, keyPath)
            let same = false
            try {
              same = inline.found && idb.cmp(k, inline.key) === 0
            } catch {
              same = false
            }
            if (!same) refuse(`${dbName}: a row of store ${store} exported under ${keyText(k)}: ${inline.found ? `its in-line key ${keyText(inline.key)} differs from the key it was exported under` : `it has no in-line key at ${JSON.stringify(keyPath)}`}`)
          }
        open!.owed.set(store, owed - rows.length)
        // add, never put: a key already in the store (from this line or an earlier one, as IndexedDB compares
        // keys) is refused, naming store and key, instead of overwriting a row the counts were taken over
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(store, 'readwrite')
          const os = tx.objectStore(store)
          let why: string | null = null
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(new SnapshotError(why ?? `rows of ${store} cannot be written (${tx.error?.message ?? 'error'})`))
          tx.onabort = () => reject(new SnapshotError(why ?? `rows of ${store} cannot be written (${tx.error?.message ?? 'aborted'})`))
          try {
            for (const [k, v] of decoded) {
              const r = keyPath === null ? os.add(v, k as IDBValidKey) : os.add(v)
              r.onerror = () => {
                why ??= r.error?.name === 'ConstraintError' ? `${dbName}: store ${store} has the key ${keyText(k)} twice` : `${dbName}: a row of store ${store} under ${keyText(k)} cannot be written (${r.error?.message ?? 'error'})`
              }
            }
          } catch (e) {
            why ??= `rows of ${store} cannot be written (${e instanceof Error ? e.message : String(e)})`
            tx.abort()
          }
        })
        return
      }
      case 'end': {
        if (stage !== 'devices') refuse(stage === 'header' ? 'no header' : 'the end before every device')
        await closeDevice()
        if (devices.length !== owners.length) refuse(`device ${owners[devices.length]} is missing`)
        if (o.lines !== n) refuse(`the end counts ${JSON.stringify(o.lines)} lines, ${n} were read`)
        stage = 'ended'
        return
      }
      default:
        return refuse(`unknown line ${JSON.stringify(kind)}`)
    }
  }

  const push = async (line: string): Promise<void> => {
    if (stage === 'ended') refuse('a line after the end')
    if (stage === 'failed') refuse('a line after the snapshot was refused')
    try {
      let o: unknown
      try {
        o = JSON.parse(line)
      } catch {
        return refuse(`line ${n + 1} is no JSON`)
      }
      if (!isObject(o)) return refuse(`line ${n + 1} is no object`)
      // a line is exactly the text the writer wrote (JSON.stringify of its value): a key named twice in one
      // object, which JSON.parse would take silently as the last, or any other edit of the text is refused
      if (JSON.stringify(o) !== line) refuse(`line ${n + 1} is not in the form the writer writes (a key named twice, or the text edited)`)
      if (n === 0 && o.kind !== 'header') refuse('it does not start with a header of a gesture measurement stock')
      await step(o)
      if (o.kind !== 'end') n++
    } catch (e) {
      dispose()
      throw e instanceof SnapshotError ? e : new SnapshotError(e instanceof Error ? e.message : String(e))
    }
  }
  return {
    push,
    /** closes what the reader opened; it takes nothing more */
    dispose,
    /** what was restored; refuses a snapshot that did not reach its end line */
    end(): Restored {
      if (stage !== 'ended') {
        const why = stage === 'failed' ? 'it was refused' : `it was cut short after ${n} lines (no end line)`
        dispose()
        return refuse(why)
      }
      return {
        header: header!,
        note,
        clock: world!.clock,
        meta: world!.meta,
        mediator: mediator!,
        devices: devices.map(({ owner, seed, entropy, device, idb, databases }) => ({ owner, seed, entropy, device, idb, databases })),
      }
    },
  }
}

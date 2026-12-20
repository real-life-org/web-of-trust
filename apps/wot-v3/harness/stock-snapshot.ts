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
import type { EntropyUsed } from './loopback'
import type { MediatorDump } from './mediator-double'

export const SNAPSHOT_FORMAT = 'wot-v3-gesture-stock'
export const SNAPSHOT_VERSION = 1
/** a binary value from this size on goes into blob lines of its own */
export const BLOB_MIN_BYTES = 1 << 20
/** the bytes of one blob line */
const BLOB_PART_BYTES = 3 * (1 << 20)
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
export function encodeValue(v: unknown, large?: (bytes: Uint8Array) => number): unknown {
  const enc = (x: unknown): unknown => {
    if (x === null || typeof x === 'string' || typeof x === 'boolean') return x
    if (x === undefined) return { $: 'undefined' }
    if (typeof x === 'number') return Number.isFinite(x) && !Object.is(x, -0) ? x : { $: 'number', v: Object.is(x, -0) ? '-0' : String(x) }
    if (typeof x === 'bigint') return { $: 'bigint', v: x.toString() }
    if (typeof x !== 'object') throw new Error(`snapshot: a value of type ${typeof x} cannot be exported`)
    const tag = tagOf(x)
    if (tag === 'ArrayBuffer' || (TYPED as readonly string[]).includes(tag) || tag === 'DataView') {
      const bytes = bytesOf(x as ArrayBuffer)
      if (large && bytes.length >= BLOB_MIN_BYTES) return { $: tag, blob: large(bytes) }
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
      case 'Map':
        return new Map((o.v as [unknown, unknown][]).map(([k, y]) => [dec(k), dec(y)]))
      case 'Set':
        return new Set((o.v as unknown[]).map(dec))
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

function schemaOf(db: IDBDatabase): DbSchema {
  const names = [...db.objectStoreNames]
  const stores: StoreSchema[] = []
  if (names.length > 0) {
    const tx = db.transaction(names, 'readonly')
    for (const n of names) {
      const s = tx.objectStore(n)
      stores.push({
        name: n,
        keyPath: s.keyPath as string | string[] | null,
        autoIncrement: s.autoIncrement,
        indexes: [...s.indexNames].map((i) => {
          const x = s.index(i)
          return { name: i, keyPath: x.keyPath as string | string[], unique: x.unique, multiEntry: x.multiEntry }
        }),
      })
    }
  }
  return { name: db.name, version: db.version, stores }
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

// ── the lines ───────────────────────────────────────────────────────────────────────────────────────────

export interface SnapshotHeader {
  readonly kind: 'header'
  readonly format: typeof SNAPSHOT_FORMAT
  readonly version: number
  /** the app commit the stock was built with (the page's `build` parameter) */
  readonly build: string
  /** the library version (the page's `lib` parameter, the driver reads it from the installed package) */
  readonly lib: string
  /** the holder codec of the library that built the stock */
  readonly codec: number
  readonly peers: number
  readonly msgs: number
  readonly pending: number
  /** what the stock check counted on A before the export */
  readonly check: { readonly contacts: number; readonly conversations: number; readonly openOut: number; readonly pendingOut: number | null }
  /** the length of the JSON text of A's last holder commit before the export (characters) */
  readonly stateChars: number | null
  /** how long the build took (ms) */
  readonly setupMs: number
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

export interface SnapshotWorld<M> {
  /** the virtual clock */
  readonly clock: number
  readonly mediator: MediatorDump
  /** what the measurement needs of the run beyond the devices (gesture-measure.tsx) */
  readonly meta: M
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
export async function* snapshotLines<M>(header: Omit<SnapshotHeader, 'kind' | 'format' | 'version'>, world: SnapshotWorld<M>, devices: readonly SnapshotDevice[]): AsyncGenerator<string> {
  let n = 0
  const line = (o: unknown) => {
    n++
    return JSON.stringify(o)
  }
  yield line({ kind: 'header', format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, ...header })
  yield line({ kind: 'world', clock: world.clock, meta: encodeValue(world.meta) })
  const m = world.mediator
  yield line({ kind: 'mediator', xSecret: toBase64(m.xSecret), oldSecrets: m.oldSecrets.map(toBase64), last: m.last })
  for (const [did, frames] of m.held) yield line({ kind: 'mediator.held', did, frames })
  for (let i = 0; i < m.sent.length; i += 1000) yield line({ kind: 'mediator.sent', items: m.sent.slice(i, i + 1000) })
  let blobs = 0
  for (const d of devices) {
    yield line(deviceLine(d))
    for (const name of d.databases) {
      const db = await openExisting(d.idb, name)
      try {
        // the name as the device's factory names it (a scoped factory's database carries its prefix)
        const schema = { ...schemaOf(db), name }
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
                const id = blobs++
                large.push({ id, bytes })
                return id
              }
              const row = [encodeValue(key, take), encodeValue(value, take)]
              for (const b of large)
                for (let at = 0; at < b.bytes.length; at += BLOB_PART_BYTES)
                  pending.push(line({ kind: 'blob', id: b.id, len: b.bytes.length, at, b: toBase64(b.bytes.subarray(at, at + BLOB_PART_BYTES)) }))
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

/** The header's checks against the library of this page: the format and its version must be this page's;
 *  a stock of an older holder codec is fine (the library migrates it when A opens), one of a newer codec
 *  is refused. Returns a note for the result, throws with the reason otherwise. */
export function checkHeader(h: unknown, codec: number): { header: SnapshotHeader; note: string | null } {
  const x = h as Partial<SnapshotHeader> | null
  if (!x || x.kind !== 'header' || x.format !== SNAPSHOT_FORMAT) throw new Error('the snapshot does not start with a header of a gesture measurement stock')
  if (x.version !== SNAPSHOT_VERSION) throw new Error(`the snapshot has format version ${String(x.version)}, this page reads version ${SNAPSHOT_VERSION}`)
  if (typeof x.codec !== 'number') throw new Error('the snapshot names no holder codec')
  if (x.codec > codec) throw new Error(`the snapshot's stock was built at holder codec ${x.codec}, newer than this library's ${codec}: it cannot be opened here; build the stock again with this version`)
  for (const k of ['peers', 'msgs', 'pending'] as const) if (!Number.isSafeInteger(x[k])) throw new Error(`the snapshot's header has no ${k}`)
  return { header: x as SnapshotHeader, note: x.codec < codec ? `the stock was built at holder codec ${x.codec}; the library (codec ${codec}) migrated it when A opened` : null }
}

/** What the reader restored. */
export interface Restored<M> {
  readonly header: SnapshotHeader
  readonly note: string | null
  readonly clock: number
  readonly mediator: MediatorDump
  readonly meta: M
  readonly devices: readonly SnapshotDevice[]
}

/** Reads a snapshot line by line: `push` each line in order, then `end()`. Each database is restored into
 *  the factory `idbFor(owner)` gives for its device as its rows arrive (a database of that name must not
 *  exist there yet); the header is checked against `codec` on its arrival. */
export function snapshotReader<M>(opts: { codec: number; idbFor: (owner: string) => IDBFactory }) {
  let n = 0
  let header: { header: SnapshotHeader; note: string | null } | null = null
  let world: { clock: number; meta: M } | null = null
  let mediator: { xSecret: Uint8Array; oldSecrets: Uint8Array[]; last: [string, string][]; held: [string, [string, string][]][]; sent: { did: string; data: string }[] } | null = null
  const devices = new Map<string, { seed: number; entropy: EntropyUsed; device: FakeDevice; idb: IDBFactory; databases: string[] }>()
  const blobs = new Map<number, Uint8Array>()
  /** the database the rows go to now */
  let open: { owner: string; name: string; db: IDBDatabase } | null = null
  let ended = false
  const close = () => {
    open?.db.close()
    open = null
  }
  const create = (idb: IDBFactory, schema: DbSchema): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      let fresh = false
      const r = idb.open(schema.name, schema.version)
      r.onupgradeneeded = () => {
        fresh = r.result.objectStoreNames.length === 0
        for (const s of schema.stores) {
          const os = r.result.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement })
          for (const i of s.indexes) os.createIndex(i.name, i.keyPath, { unique: i.unique, multiEntry: i.multiEntry })
        }
      }
      r.onsuccess = () => {
        if (!fresh) {
          r.result.close()
          reject(new Error(`snapshot: the database ${schema.name} exists already`))
        } else resolve(r.result)
      }
      r.onerror = () => reject(r.error ?? new Error(`snapshot: cannot make ${schema.name}`))
      r.onblocked = () => reject(new Error(`snapshot: making ${schema.name} is blocked`))
    })
  const push = async (text: string): Promise<void> => {
    if (ended) throw new Error('snapshot: a line after the end')
    const o = JSON.parse(text) as { kind: string } & Record<string, unknown>
    if (n === 0) header = checkHeader(o, opts.codec)
    else if (o.kind === 'header') throw new Error('snapshot: a second header')
    if (o.kind === 'end') {
      if (o.lines !== n) throw new Error(`snapshot: the end counts ${String(o.lines)} lines, ${n} were read`)
      close()
      ended = true
      return
    }
    n++
    switch (o.kind) {
      case 'header':
        return
      case 'world':
        world = { clock: o.clock as number, meta: decodeValue(o.meta) as M }
        return
      case 'mediator':
        mediator = { xSecret: fromBase64(o.xSecret as string), oldSecrets: (o.oldSecrets as string[]).map(fromBase64), last: o.last as [string, string][], held: [], sent: [] }
        return
      case 'mediator.held':
        if (!mediator) throw new Error('snapshot: mediator frames before the mediator')
        mediator.held.push([o.did as string, o.frames as [string, string][]])
        return
      case 'mediator.sent':
        if (!mediator) throw new Error('snapshot: mediator acks before the mediator')
        mediator.sent.push(...(o.items as { did: string; data: string }[]))
        return
      case 'device': {
        close()
        const owner = o.owner as string
        if (devices.has(owner)) throw new Error(`snapshot: device ${owner} twice`)
        const device = fakeDevice()
        const vault = decodeValue(o.vault) as { vaults: Map<string, unknown>; meta: Map<string, unknown> }
        for (const [k, v] of vault.vaults) device.vault.stores.vaults.set(k, v)
        for (const [k, v] of vault.meta) device.vault.stores.meta.set(k, v)
        for (const [k, v] of decodeValue(o.keystore) as Map<string, Uint8Array>) device.keystore.set(k, v)
        for (const [k, v] of decodeValue(o.prefs) as Map<string, string>) device.prefs.set(k, v)
        devices.set(owner, { seed: o.seed as number, entropy: o.entropy as EntropyUsed, device, idb: opts.idbFor(owner), databases: o.databases as string[] })
        return
      }
      case 'db': {
        close()
        const owner = o.owner as string
        const d = devices.get(owner)
        if (!d) throw new Error(`snapshot: a database of ${owner} before its device`)
        const schema = o as unknown as DbSchema
        if (!d.databases.includes(schema.name)) throw new Error(`snapshot: ${schema.name} is not a database of ${owner}`)
        open = { owner, name: schema.name, db: await create(d.idb, schema) }
        return
      }
      case 'blob': {
        const id = o.id as number
        const len = o.len as number
        let b = blobs.get(id)
        if (!b) blobs.set(id, (b = new Uint8Array(len)))
        b.set(fromBase64(o.b as string), o.at as number)
        return
      }
      case 'rows': {
        if (!open || open.owner !== o.owner || open.name !== o.db) throw new Error(`snapshot: rows of ${String(o.db)} outside its database`)
        const store = o.store as string
        const blobOf = (id: number) => {
          const b = blobs.get(id)
          if (!b) throw new Error(`snapshot: blob ${id} missing`)
          blobs.delete(id)
          return b
        }
        const rows = (o.rows as [unknown, unknown][]).map(([k, v]) => [decodeValue(k, blobOf), decodeValue(v, blobOf)] as const)
        const db = open.db
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(store, 'readwrite')
          const os = tx.objectStore(store)
          for (const [k, v] of rows) {
            if (os.keyPath === null) os.put(v, k as IDBValidKey)
            else os.put(v)
          }
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error ?? new Error(`snapshot: writing ${store} failed`))
          tx.onabort = () => reject(tx.error ?? new Error(`snapshot: writing ${store} aborted`))
        })
        return
      }
      default:
        throw new Error(`snapshot: unknown line ${o.kind}`)
    }
  }
  return {
    push,
    /** what was restored; throws when the snapshot ended early or lacked a part */
    end(): Restored<M> {
      if (!ended) throw new Error(`snapshot: cut short after ${n} lines (no end line)`)
      if (!header || !world || !mediator) throw new Error('snapshot: header, world or mediator missing')
      if (blobs.size > 0) throw new Error(`snapshot: ${blobs.size} blob(s) no row used`)
      return {
        header: header.header,
        note: header.note,
        clock: world.clock,
        meta: world.meta,
        mediator,
        devices: [...devices].map(([owner, d]) => ({ owner, ...d })),
      }
    },
  }
}

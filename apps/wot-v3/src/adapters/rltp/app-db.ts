// app-db (architecture §3.1): the adapter's own encrypted IndexedDB `wot-v3-app-<ns>` beside the holder
// store. Object stores: `kv` (applied commit mark, app sequence, clock high mark, encounter cache,
// projection ledger), `intents` (the intent journal, §3.4), `log` (conversation lines the adapter owns:
// system lines, later messages). Every value is sealed under the DEK with AAD `<db>/<store>/<key>`.
// Writes go in one transaction per call; `readAll` reads every store in one read transaction, so a
// projection bundle sees the app part on one state (§3.1 "Projektion", N1). Sealable per generation.
// The opened values are kept in memory (one writer per device, §3.1): the database is opened and read
// once, every later read is served from memory, every write updates it once its transaction holds. A
// read waits for the writes whose transaction is open, as a read transaction after them would. The
// values handed out are frozen: a reader that changes one fails loudly instead of changing the store.

import { done, openDb, req, StoreSealedError, type Seal } from './idb'
import { inSpan, type PerfProbe } from './perf'
import { KV } from './app-data'
import type { SealedBlob, Sealer } from './sealed'

export const APP_STORES = ['kv', 'intents', 'log'] as const
export type AppStoreName = (typeof APP_STORES)[number]

export interface AppWrite {
  readonly store: AppStoreName
  readonly key: string
  /** null deletes */
  readonly value: unknown
}

export interface AppSnapshot {
  readonly kv: ReadonlyMap<string, unknown>
  readonly intents: ReadonlyMap<string, unknown>
  readonly log: ReadonlyMap<string, unknown>
}

export interface AppDb {
  readonly name: string
  readAll(): Promise<AppSnapshot>
  get<T>(store: AppStoreName, key: string): Promise<T | undefined>
  write(writes: readonly AppWrite[]): Promise<void>
  close(): void
}

/** a JSON value frozen in depth (a parsed value: plain objects and arrays) */
function frozen<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const x of Object.values(v as object)) frozen(x)
  }
  return v
}

/** What a write holds, by kind only (the probe's timeline): per store the records, an intent by its state, a
 *  line by its kind, a kv entry by its fixed key (`ack/<id>` as `ack`); no contents, no ids */
export function writeKinds(writes: readonly AppWrite[]): string {
  const known = new Set<string>(Object.values(KV))
  const kinds = new Map<string, number>()
  for (const w of writes) {
    const v = w.value as { state?: unknown; kind?: unknown } | null
    const sub =
      w.value === null
        ? 'deleted'
        : w.store === 'kv'
          ? known.has(w.key)
            ? w.key
            : w.key.startsWith(KV.acks)
              ? 'ack'
              : 'other'
          : w.store === 'intents'
            ? typeof v?.state === 'string' ? v.state : 'other'
            : typeof v?.kind === 'string' ? v.kind : 'other'
    const k = `${w.store}:${sub}`
    kinds.set(k, (kinds.get(k) ?? 0) + 1)
  }
  return [...kinds].map(([k, n]) => (n > 1 ? `${k}×${n}` : k)).join(' ')
}

/** `perf`: counts `app.readAll` and `app.write`, and times each write (`app.write`; on the timeline with
 *  the kinds it writes, `writeKinds`) */
export function idbAppDb(opts: { idb: IDBFactory; name: string; sealer: Sealer; seal: Seal; perf?: PerfProbe }): AppDb {
  const perf = opts.perf
  let db: Promise<IDBDatabase> | null = null
  /** closed for good: never reopens (and so never recreates) its database (review 420 R1-2) */
  let closed = false
  const guard = (write: boolean) => {
    if (closed || (write && opts.seal.sealed)) throw new StoreSealedError(opts.name)
  }
  const open = () => {
    guard(false)
    return (db ??= openDb(opts.idb, opts.name, APP_STORES))
  }
  const aad = (store: string, key: string) => `${opts.name}/${store}/${key}`
  /** every store's opened values, read once; a failed read is tried again by the next reader */
  let mem: Promise<Record<AppStoreName, Map<string, unknown>>> | null = null
  /** writes whose transaction is open: a read waits for them */
  const writing = new Set<Promise<unknown>>()
  const load = async (): Promise<Record<AppStoreName, Map<string, unknown>>> => {
    const d = await open()
    const tx = d.transaction([...APP_STORES], 'readonly')
    const raw = await Promise.all(
      APP_STORES.map(async (s) => {
        const os = tx.objectStore(s)
        const [keys, values] = await Promise.all([req(os.getAllKeys()), req(os.getAll())])
        return [s, keys as string[], values as SealedBlob[]] as const
      }),
    )
    const out = {} as Record<AppStoreName, Map<string, unknown>>
    for (const [s, keys, values] of raw) {
      const opened = await Promise.all(keys.map(async (k, i) => [k, frozen(await opts.sealer.open<unknown>(aad(s, k), values[i] as SealedBlob))] as const))
      out[s] = new Map(opened)
    }
    return out
  }
  const current = async () => {
    guard(false)
    if (writing.size > 0) await Promise.allSettled([...writing])
    mem ??= load().catch((e: unknown) => {
      mem = null
      throw e
    })
    return mem
  }
  const write = async (writes: readonly AppWrite[]): Promise<void> => {
    guard(true)
    const sealed = await Promise.all(
      writes.map(async (w) => {
        if (w.value === null) return { w, blob: null, value: null }
        const text = JSON.stringify(w.value)
        return { w, blob: await opts.sealer.sealText(aad(w.store, w.key), text), value: frozen(JSON.parse(text) as unknown) }
      }),
    )
    guard(true)
    const d = await open()
    guard(true)
    const stores = [...new Set(writes.map((w) => w.store))]
    if (stores.length === 0) return
    const tx = d.transaction(stores, 'readwrite')
    for (const { w, blob } of sealed) {
      const os = tx.objectStore(w.store)
      if (blob === null) os.delete(w.key)
      else os.put(blob, w.key)
    }
    // memory follows the transaction once it holds; values not loaded yet are read from the database
    const held = done(tx).then(async () => {
      if (!mem) return
      const m = await mem.catch(() => null)
      if (!m) return
      for (const { w, value } of sealed) {
        if (value === null) m[w.store].delete(w.key)
        else m[w.store].set(w.key, value)
      }
    })
    writing.add(held)
    try {
      await held
    } finally {
      writing.delete(held)
    }
  }
  return {
    name: opts.name,
    async readAll() {
      perf?.count('app.readAll')
      const m = await current()
      return { kv: new Map(m.kv), intents: new Map(m.intents), log: new Map(m.log) }
    },
    async get<T>(store: AppStoreName, key: string) {
      return (await current())[store].get(key) as T | undefined
    },
    write(writes) {
      perf?.count('app.write')
      return inSpan(perf, 'app.write', () => write(writes), () => writeKinds(writes))
    },
    close() {
      closed = true
      mem = null
      void db?.then((d) => d.close()).catch(() => undefined)
      db = null
    },
  }
}

// The library's Store port over IndexedDB (architecture §3.1 "Speicher"): the holder state as an
// opaque JSON value, sealed under the DEK (AAD = database name), compare-and-swap on a version token
// that is a fresh UUID per commit (never reused, no ABA). One writer per holder is the adapter's job
// (identity runtime + Web Lock). Sealable per generation: after seal() no commit starts.
// The plain text of the version last read or written is kept in memory. Beside the row, the store keeps
// its version alone under `version`, written in the same transaction: a read looks at that small value
// first, and while it names the version held in memory the row is not read and the blob not opened (a
// version is never reused, so the same version is the same content). A database written before that key
// existed, or by a version of the app without it, has none or an older one there: the read takes the row.
// A snapshot's state is parsed when it is read, its own copy each time (independent snapshots); the
// library reads it only when the version is not the one it decoded last, so most reads parse nothing.

import type { CommitResult, HolderState, Store, StoreSnapshot } from '@real-life/trust-protocol'
import { done, openDb, req, StoreSealedError, type Seal } from './idb'
import type { SealedBlob, Sealer } from './sealed'

const OS = 'holder'
const KEY = 'state'
/** the version of the row under KEY, alone, written with it */
const VERSION = 'version'

interface Row {
  readonly version: string
  readonly blob: SealedBlob
}

export interface HolderStore extends Store {
  close(): void
}

export function idbHolderStore(opts: { idb: IDBFactory; name: string; sealer: Sealer; uuid: () => string; seal: Seal }): HolderStore {
  let db: Promise<IDBDatabase> | null = null
  /** closed for good: a closed store never opens its database again (a late writer must not recreate
   *  a database the wipe removed, review 420 R1-2) */
  let closed = false
  const guard = (write: boolean) => {
    if (closed || (write && opts.seal.sealed)) throw new StoreSealedError(opts.name)
  }
  const open = () => {
    guard(false)
    return (db ??= openDb(opts.idb, opts.name, [OS]))
  }
  /** the plain text of one stored version */
  let plain: { readonly version: string; readonly text: string } | null = null
  return {
    async read(): Promise<StoreSnapshot> {
      const d = await open()
      const tx = d.transaction(OS, 'readonly')
      const os = tx.objectStore(OS)
      const named = (await req(os.get(VERSION))) as unknown
      let held = plain
      if (held === null || named !== held.version) {
        const row = (await req(os.get(KEY))) as Row | undefined
        if (!row) return { state: null, version: null }
        if (held?.version !== row.version) held = { version: row.version, text: await opts.sealer.openText(opts.name, row.blob) }
        plain = held
      }
      const { version, text } = held
      let state: unknown
      let parsed = false
      return {
        version,
        get state() {
          if (!parsed) {
            state = JSON.parse(text) as unknown
            parsed = true
          }
          return state
        },
      }
    },
    async commit(version: string | null, next: HolderState): Promise<CommitResult> {
      guard(true)
      // encryption is async and cannot run inside an IndexedDB transaction: seal first, then check
      // the seal again before the database is touched
      const text = JSON.stringify(next)
      const blob = await opts.sealer.sealText(opts.name, text)
      guard(true)
      const d = await open()
      guard(true)
      const tx = d.transaction(OS, 'readwrite')
      const os = tx.objectStore(OS)
      const current = (await req(os.get(KEY))) as Row | undefined
      if ((current?.version ?? null) !== version) {
        tx.abort()
        await done(tx).catch(() => undefined)
        return { ok: false, reason: 'conflict' }
      }
      const fresh = opts.uuid()
      os.put({ version: fresh, blob } satisfies Row, KEY)
      os.put(fresh, VERSION)
      await done(tx)
      plain = { version: fresh, text }
      return { ok: true, version: fresh }
    },
    close() {
      closed = true
      plain = null
      void db?.then((d) => d.close()).catch(() => undefined)
      db = null
    },
  }
}

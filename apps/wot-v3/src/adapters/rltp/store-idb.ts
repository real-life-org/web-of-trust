// The library's Store port over IndexedDB (architecture §3.1 "Speicher"): the holder state as an
// opaque JSON value, sealed under the DEK (AAD = database name), compare-and-swap on a version token
// that is a fresh UUID per commit (never reused, no ABA). One writer per holder is the adapter's job
// (identity runtime + Web Lock). Sealable per generation: after seal() no commit starts.
// The plain text of the version last read or written is kept in memory: a read takes the row, and while
// the row's own version is the one held, the blob is not opened again (a version is never reused, so the
// same version is the same content). The version always comes from the row itself, whoever wrote it. A
// snapshot's state is parsed when it is read, its own copy each time (independent snapshots); the
// library reads it only when the version is not the one it decoded last, so most reads parse nothing.

import type { CommitResult, HolderState, Store, StoreSnapshot } from '@real-life/trust-protocol'
import { done, openDb, req, StoreSealedError, type Seal } from './idb'
import { inSpan, mark, type PerfProbe } from './perf'
import type { SealedBlob, Sealer } from './sealed'

const OS = 'holder'
const KEY = 'state'

interface Row {
  readonly version: string
  readonly blob: SealedBlob
}

export interface HolderStore extends Store {
  close(): void
}

/** `perf`: reads (`store.read`; `store.read.opened` when the blob is opened, `store.parse` for each
 *  parse) and commits (`store.commit`; `store.commit.chars`, the length of the JSON text a commit wrote, in UTF-16 code units, not bytes).
 *  On its timeline each read and commit starts and ends, with the holder call it runs in (`owner`, the
 *  gate's `inHolder`); a read says whether it opened the blob, a commit what it wrote */
export function idbHolderStore(opts: { idb: IDBFactory; name: string; sealer: Sealer; uuid: () => string; seal: Seal; perf?: PerfProbe; owner?: () => string | null }): HolderStore {
  const perf = opts.perf
  const owner = () => `in ${opts.owner?.() ?? 'no holder call'}`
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
  const read = async (): Promise<StoreSnapshot> => {
    const d = await open()
    const tx = d.transaction(OS, 'readonly')
    const row = (await req(tx.objectStore(OS).get(KEY))) as Row | undefined
    if (!row) {
      mark(perf, 'store.read.result', 'row read, empty')
      return { state: null, version: null }
    }
    if (plain?.version !== row.version) {
      perf?.count('store.read.opened')
      plain = { version: row.version, text: await opts.sealer.openText(opts.name, row.blob) }
      mark(perf, 'store.read.result', 'row read, blob opened')
    } else mark(perf, 'store.read.result', 'row read, kept plain text (not opened)')
    // the state is parsed when it is read, its own copy per snapshot; the library reads it only for a
    // version it has not decoded, so a read of an unchanged version parses nothing
    const { version, text } = plain
    let state: unknown
    let parsed = false
    return {
      version,
      get state() {
        if (!parsed) {
          perf?.count('store.parse')
          state = JSON.parse(text) as unknown
          parsed = true
        }
        return state
      },
    }
  }
  const commit = async (version: string | null, next: HolderState): Promise<CommitResult> => {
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
      mark(perf, 'store.commit.result', () => `conflict, ${text.length} chars not written`)
      return { ok: false, reason: 'conflict' }
    }
    const fresh = opts.uuid()
    os.put({ version: fresh, blob } satisfies Row, KEY)
    await done(tx)
    plain = { version: fresh, text }
    perf?.count('store.commit.chars', text.length)
    mark(perf, 'store.commit.result', () => `${text.length} chars written`)
    return { ok: true, version: fresh }
  }
  return {
    read() {
      perf?.count('store.read')
      return inSpan(perf, 'store.read', read, owner)
    },
    commit(version, next) {
      perf?.count('store.commit')
      return inSpan(perf, 'store.commit', () => commit(version, next), owner)
    },
    close() {
      closed = true
      plain = null
      void db?.then((d) => d.close()).catch(() => undefined)
      db = null
    },
  }
}

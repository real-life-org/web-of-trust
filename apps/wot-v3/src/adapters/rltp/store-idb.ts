// The library's Store port over IndexedDB (architecture §3.1 "Speicher"): the holder state as an
// opaque JSON value in one row (`{ version, blob }` under the key 'state'), sealed under the DEK
// (AAD = database name), compare-and-swap on a version token that is a fresh UUID per commit (never
// reused, no ABA). One writer per holder is the adapter's job (identity runtime + Web Lock). Sealable
// per generation: after seal() no commit starts.
//
// The store keeps the plain text of the version it last read or wrote (`held`). Two modes:
// - default: every read takes the row; while the row's version is the one held, the blob is not
//   opened again (a version is never reused, so the same version is the same content). The version
//   always comes from the row, whoever wrote it: a write by any other party is seen by the next read.
// - exclusive: only for an instance whose opener proved that it alone writes this database (a real
//   exclusive Web Lock covers the instance's whole lifetime, host.ts). A read answers from `held`
//   without any IndexedDB transaction; only when nothing is held (first read, after the cache ended)
//   it takes the row. Absence is never held: an empty store is asked again on every read.
// Invariant: while a snapshot can be served from memory, this instance knows every completed change
// to its row, or it has dropped its text. Its own completed commits publish their text; anything whose
// outcome it cannot know ends the cache: a commit conflict, any commit that rejects or throws (the
// outcome is unknown; the engine resolves it by re-reading, and that read must take the row), close,
// and the loss of the connection (the store then retires: it rejects every later call like a closed
// store). The database cannot be deleted or upgraded under a live cache: that waits for this
// instance's connection, which it keeps open until it closes. Each change of what may be true of the
// row advances `epoch`; a read installs the text it opened only in the epoch it started in, so a read
// that overlapped a commit, a conflict, an error or the close never brings back an older text.
// commit() stays authoritative in both modes: it compares the row's own version inside the readwrite
// transaction, so a stale snapshot can never overwrite another write; it can only conflict.
// A snapshot's state is parsed when it is read, its own copy each time (independent snapshots); the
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

/** the plain text of one stored version */
interface Held {
  readonly version: string
  readonly text: string
}

/** A snapshot over a held text: its state is parsed on first access, its own copy per snapshot. */
function snapshotOf(held: Held, perf: PerfProbe | undefined): StoreSnapshot {
  const { version, text } = held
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

/** `exclusive`: answer reads from memory (see the head of this file); only for an instance that a
 *  real exclusive lock covers for its whole lifetime, default false (a row check per read).
 *  `perf`: reads (`store.read`; `store.read.row` when the read took the row, not the held text;
 *  `store.read.opened` when the blob was opened; `store.parse` for each parse) and commits
 *  (`store.commit`; `store.commit.chars`, the length of the JSON text a commit wrote, in UTF-16 code
 *  units, not bytes). On its timeline each read and commit starts and ends, with the holder call it
 *  runs in (`owner`, the gate's `inHolder`); a read says where its answer came from, a commit what
 *  it wrote */
export function idbHolderStore(opts: { idb: IDBFactory; name: string; sealer: Sealer; uuid: () => string; seal: Seal; exclusive?: boolean; perf?: PerfProbe; owner?: () => string | null }): HolderStore {
  const perf = opts.perf
  const owner = () => `in ${opts.owner?.() ?? 'no holder call'}`
  const exclusive = opts.exclusive === true
  let db: Promise<IDBDatabase> | null = null
  /** closed for good: a closed store never opens its database again (a late writer must not recreate
   *  a database the wipe removed, review 420 R1-2), and never answers from memory */
  let closed = false
  let held: Held | null = null
  /** advanced whenever what this instance may assume about its row changes: a published commit, a
   *  conflict, a failed commit, the close */
  let epoch = 0
  /** ends the cache: nothing is held, and no read that started before may install its text */
  const drop = () => {
    held = null
    epoch++
  }
  /** the one place that puts a text into `held`: only in the epoch `at` was taken in, and never on a
   *  closed store */
  const install = (at: number, h: Held) => {
    if (epoch === at && !closed) held = h
  }
  const guard = (write: boolean) => {
    if (closed || (write && opts.seal.sealed)) throw new StoreSealedError(opts.name)
  }
  const close = () => {
    closed = true
    drop()
    // the handler is taken off first: left on the connection it would keep this store, and through
    // it the whole opening, reachable from the database after the close
    void db
      ?.then((d) => {
        d.onclose = null
        d.close()
      })
      .catch(() => undefined)
    db = null
  }
  const open = () => {
    guard(false)
    if (db !== null) return db
    const opening = openDb(opts.idb, opts.name, [OS]).then((d) => {
      // the browser closed the connection (site data cleared, storage failure): the store retires
      // instead of answering from memory where a transaction would fail; a new opening starts fresh.
      // A versionchange (another party deletes or upgrades this database) is not answered: that
      // party waits until this store closes, so the row cannot change under the held text
      d.onclose = () => close()
      return d
    })
    // an opening that failed is the end of the calls that wait for it, not of the store: the next call
    // opens anew. Registered before any caller waits, so a caller that retries at once finds it gone
    opening.catch(() => {
      if (db === opening) db = null
    })
    return (db = opening)
  }
  const read = async (): Promise<StoreSnapshot> => {
    guard(false)
    if (exclusive && held) {
      mark(perf, 'store.read.result', 'from memory, no row read')
      return snapshotOf(held, perf)
    }
    const at = epoch
    const d = await open()
    const tx = d.transaction(OS, 'readonly')
    const row = (await req(tx.objectStore(OS).get(KEY))) as Row | undefined
    perf?.count('store.read.row')
    if (!row) {
      mark(perf, 'store.read.result', 'row read, empty')
      return { state: null, version: null }
    }
    let mine: Held
    if (held?.version === row.version) {
      mine = held
      mark(perf, 'store.read.result', 'row read, kept plain text (not opened)')
    } else {
      perf?.count('store.read.opened')
      mine = { version: row.version, text: await opts.sealer.openText(opts.name, row.blob) }
      install(at, mine)
      mark(perf, 'store.read.result', 'row read, blob opened')
    }
    return snapshotOf(mine, perf)
  }
  const commit = async (version: string | null, next: HolderState): Promise<CommitResult> => {
    guard(true)
    // the text is taken before anything waits: the caller's object may change afterwards
    const text = JSON.stringify(next)
    // encryption is async and cannot run inside an IndexedDB transaction: seal first, then check
    // the seal again before the database is touched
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
      drop()
      mark(perf, 'store.commit.result', () => `conflict, ${text.length} chars not written`)
      return { ok: false, reason: 'conflict' }
    }
    const fresh = opts.uuid()
    os.put({ version: fresh, blob } satisfies Row, KEY)
    await done(tx)
    // published: the transaction completed. A read that began before this may not install its text;
    // a store closed meanwhile holds nothing again
    install(++epoch, { version: fresh, text })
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
      return inSpan(
        perf,
        'store.commit',
        async () => {
          try {
            return await commit(version, next)
          } catch (e) {
            // the outcome is unknown (or nothing was written): the next read takes the row
            drop()
            throw e
          }
        },
        owner,
      )
    },
    close,
  }
}

// @vitest-environment node
// The holder store's two read modes (store-idb.ts): the default takes the row on every read; the
// exclusive mode answers from the text it holds and takes the row only when nothing is held. Both are
// run against a reference model over enumerated and generated traces; then what only one mode does,
// the cases where the cache must end (conflict, a failed commit, close, a lost connection), the
// read/commit publication race, and the host that opens the store exclusive only under a real lock.
import { afterEach, describe, expect, it, test, vi } from 'vitest'
import { IDBFactory, IDBDatabase } from 'fake-indexeddb'
import { storeContract } from '../../src/adapters/rltp/testing'
import { idbHolderStore, type HolderStore } from '../../src/adapters/rltp/store-idb'
import { createSealer, type Sealer } from '../../src/adapters/rltp/sealed'
import { StoreSealedError } from '../../src/adapters/rltp/idb'
import { createPerfProbe } from '../../src/adapters/rltp/perf'
import { rltpHolderHost } from '../../src/adapters/rltp/host'
import { webLockWriter } from '../../src/adapters/rltp/single-writer'
import { unconfiguredTransport } from '../../src/adapters/rltp/transport'
import { fakeEntropy, virtualClock } from '../../src/platform/fake'

const dek = new Uint8Array(32).fill(7)
const realSealer = createSealer(dek)
let n = 0
const fresh = () => `wot-v3-holder-m${++n}`

/** Counts the transactions per database and mode, keeps each database's last connection, and fails
 *  readwrite transactions on request: `before` (the transaction does not start) or `after` (the write is
 *  durable, but the commit learns only an error). */
const original = IDBDatabase.prototype.transaction
const watched = new Map<string, { readonly: number; readwrite: number; db: IDBDatabase | null; fail: 'before' | 'after' | null }>()
vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
  const w = watched.get(this.name)
  if (!w) return original.apply(this, args)
  w.db = this
  // an upgrade (versionchange) is counted as neither
  const mode = args[1] === 'readwrite' ? 'readwrite' : args[1] === 'versionchange' ? null : 'readonly'
  if (!mode) return original.apply(this, args)
  w[mode]++
  if (mode === 'readwrite' && w.fail === 'before') {
    w.fail = null
    throw new Error('injected: transaction refused')
  }
  const tx = original.apply(this, args)
  if (mode === 'readwrite' && w.fail === 'after') {
    w.fail = null
    // the transaction commits; its completion reaches the store as an error (unknown outcome)
    Object.defineProperty(tx, 'oncomplete', {
      configurable: true,
      get: () => () => (tx.onerror as ((e: Event) => void) | null)?.(new Event('error')),
      set: () => undefined,
    })
  }
  return tx
})
const watch = (name: string) => {
  const w = { readonly: 0, readwrite: 0, db: null as IDBDatabase | null, fail: null as 'before' | 'after' | null }
  watched.set(name, w)
  return w
}
afterEach(() => watched.clear())

/** a sealer whose openText waits for `gate` while it is set */
function gatedSealer(real: Sealer) {
  const g = { gate: null as Promise<void> | null, entered: 0 }
  const sealer: Sealer = {
    ...real,
    openText: async (aad, blob) => {
      g.entered++
      if (g.gate) await g.gate
      return real.openText(aad, blob)
    },
  }
  return { sealer, g }
}

type Mode = 'default' | 'exclusive'
const MODES: readonly Mode[] = ['default', 'exclusive']

async function makeStore(idb: IDBFactory, name: string, mode: Mode, extra: { sealer?: Sealer; seal?: { sealed: boolean } } = {}) {
  const perf = createPerfProbe()
  const store = idbHolderStore({ idb, name, sealer: extra.sealer ?? (await realSealer), uuid: () => crypto.randomUUID(), seal: extra.seal ?? { sealed: false }, exclusive: mode === 'exclusive', perf })
  const rows = () => perf.snapshot().counts['store.read.row'] ?? 0
  return { store, perf, rows }
}

/** writes the row as an earlier release of the app (or any party outside this store) would */
async function rawPut(idb: IDBFactory, name: string, state: unknown): Promise<string> {
  const version = crypto.randomUUID()
  const blob = await (await realSealer).sealText(name, JSON.stringify(state))
  await rawTx(idb, name, (os) => os.put({ version, blob }, 'state'))
  return version
}
function rawTx(idb: IDBFactory, name: string, fn: (os: IDBObjectStore) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const o = idb.open(name, 1)
    o.onupgradeneeded = () => o.result.createObjectStore('holder')
    o.onsuccess = () => {
      const tx = o.result.transaction('holder', 'readwrite')
      fn(tx.objectStore('holder'))
      tx.oncomplete = () => (o.result.close(), resolve())
      tx.onerror = () => reject(tx.error)
    }
    o.onerror = () => reject(o.error)
  })
}

const stateOf = async (s: HolderStore) => {
  const snap = await s.read()
  return { version: snap.version, state: snap.state }
}

describe.each(MODES)('store contract (%s)', (mode) => {
  storeContract(async () => (await makeStore(new IDBFactory(), fresh(), mode)).store, {
    test: (name, fn) => test(name, fn),
    assert: { equal: (a, b, m) => expect(a, m).toEqual(b), ok: (v, m) => expect(v, m).toBeTruthy() },
  })
})

// ── reference model ────────────────────────────────────────────────────────────────────────────────

type Op = 'read' | 'commit' | 'commit-stale' | 'commit-null' | 'seal' | 'close' | 'reopen'
const OPS: readonly Op[] = ['read', 'commit', 'commit-stale', 'commit-null', 'seal', 'close', 'reopen']

interface Model {
  durable: { token: string; json: string } | null
  live: boolean
  sealed: boolean
  /** the instance holds the text of the durable version (what an exclusive store may answer from) */
  held: boolean
}

/** Runs one trace against a fresh database and the model; every result, every row fetch of a read,
 *  and the reopened row at the end are compared. */
async function runTrace(mode: Mode, trace: readonly Op[]): Promise<void> {
  const idb = new IDBFactory()
  const name = fresh()
  const w = watch(name)
  const m: Model = { durable: null, live: true, sealed: false, held: false }
  let seal = { sealed: false }
  let cur = await makeStore(idb, name, mode, { seal })
  /** tokens this trace saw, in order; a stale one is any but the durable one */
  const seen: string[] = []
  let counter = 0
  const where = (i: number) => `${mode} [${trace.join(' ')}] step ${i} ${trace[i]}`
  for (const [i, op] of trace.entries()) {
    const at = where(i)
    if (op === 'read') {
      const before = w.readonly
      const r = cur.store.read()
      if (!m.live) {
        await expect(r, at).rejects.toBeInstanceOf(StoreSealedError)
        continue
      }
      const snap = await r
      expect(snap.version, at).toBe(m.durable?.token ?? null)
      expect(JSON.stringify(snap.state), at).toBe(m.durable?.json ?? 'null')
      // a returned snapshot is the caller's own: changing it changes no later read
      if (snap.state && typeof snap.state === 'object') (snap.state as { v: unknown }).v = 'changed by the reader'
      const fetched = w.readonly - before
      expect(fetched, `${at}: row fetches`).toBe(mode === 'exclusive' && m.held ? 0 : 1)
      m.held = m.durable !== null
    } else if (op === 'commit' || op === 'commit-stale' || op === 'commit-null') {
      const base = op === 'commit' ? (m.durable?.token ?? null) : op === 'commit-null' ? null : (seen.find((t) => t !== m.durable?.token) ?? 'never-issued')
      const next = { v: ++counter, list: [counter, { deep: counter }] }
      const json = JSON.stringify(next)
      const p = cur.store.commit(base, next as never)
      // the caller's object changes while the commit runs and after it
      next.v = -1
      ;(next.list[1] as { deep: number }).deep = -1
      if (!m.live || m.sealed) {
        await expect(p, at).rejects.toBeInstanceOf(StoreSealedError)
        m.held = false
        continue
      }
      const r = await p
      if (base === (m.durable?.token ?? null)) {
        expect(r.ok, at).toBe(true)
        if (!r.ok) return
        expect(seen, `${at}: a token is never reused`).not.toContain(r.version)
        seen.push(r.version)
        m.durable = { token: r.version, json }
        m.held = true
      } else {
        expect(r, at).toEqual({ ok: false, reason: 'conflict' })
        m.held = false
      }
      next.v = -2
    } else if (op === 'seal') {
      seal.sealed = true
      m.sealed = true
    } else if (op === 'close') {
      cur.store.close()
      m.live = false
      m.held = false
    } else {
      cur.store.close()
      seal = { sealed: false }
      cur = await makeStore(idb, name, mode, { seal })
      m.live = true
      m.sealed = false
      m.held = false
    }
  }
  cur.store.close()
  const after = await makeStore(idb, name, mode)
  const end = await stateOf(after.store)
  expect(end.version, `${mode} [${trace.join(' ')}] reopened`).toBe(m.durable?.token ?? null)
  expect(JSON.stringify(end.state)).toBe(m.durable?.json ?? 'null')
  after.store.close()
}

function* traces(len: number, prefix: Op[] = []): Generator<Op[]> {
  if (prefix.length === len) {
    yield prefix
    return
  }
  for (const op of OPS) yield* traces(len, [...prefix, op])
}

/** a small seeded generator: the same traces on every run */
function prng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

describe.each(MODES)('the store against the reference model (%s)', (mode) => {
  it('every trace of three operations', async () => {
    for (const t of traces(3)) await runTrace(mode, t)
  }, 60_000)

  it('generated traces of twelve operations', async () => {
    const rnd = prng(mode === 'default' ? 620 : 621)
    // reads and commits are more frequent than the operations that end an instance
    const weighted: Op[] = ['read', 'read', 'read', 'commit', 'commit', 'commit', 'commit-stale', 'commit-null', 'seal', 'close', 'reopen', 'reopen']
    for (let k = 0; k < 150; k++) await runTrace(mode, Array.from({ length: 12 }, () => weighted[Math.floor(rnd() * weighted.length)]!))
  }, 60_000)

  it('an empty store is asked again on every read; absence is never held', async () => {
    const idb = new IDBFactory()
    const name = fresh()
    const w = watch(name)
    const { store } = await makeStore(idb, name, mode)
    expect(await stateOf(store)).toEqual({ version: null, state: null })
    expect(await stateOf(store)).toEqual({ version: null, state: null })
    expect(w.readonly).toBe(2)
    // a row that appears is read at once
    const v = await rawPut(idb, name, { from: 'elsewhere' })
    expect(await stateOf(store)).toEqual({ version: v, state: { from: 'elsewhere' } })
  })
})

// ── what differs between the modes ─────────────────────────────────────────────────────────────────

describe('default mode: every read takes the row', () => {
  for (const by of ['another store instance', 'a raw write of an earlier release'] as const)
    it(`a write by ${by} is read before any commit; the stale CAS conflicts`, async () => {
      const idb = new IDBFactory()
      const name = fresh()
      const { store } = await makeStore(idb, name, 'default')
      const a = await store.commit(null, { v: 'A' } as never)
      if (!a.ok) throw new Error('commit A')
      expect((await stateOf(store)).state).toEqual({ v: 'A' })
      let b: string
      if (by === 'another store instance') {
        const other = (await makeStore(idb, name, 'default')).store
        const r = await other.commit(a.version, { v: 'B' } as never)
        if (!r.ok) throw new Error('commit B')
        b = r.version
        other.close()
      } else b = await rawPut(idb, name, { v: 'B' })
      expect(await stateOf(store)).toEqual({ version: b, state: { v: 'B' } })
      expect(await store.commit(a.version, { v: 'C' } as never)).toEqual({ ok: false, reason: 'conflict' })
      expect(await stateOf(store)).toEqual({ version: b, state: { v: 'B' } })
      const c = await store.commit(b, { v: 'C' } as never)
      expect(c.ok).toBe(true)
      expect((await stateOf(store)).state).toEqual({ v: 'C' })
    })

  it('a removed row is read as empty before any commit; the stale CAS conflicts, a commit from null succeeds', async () => {
    const idb = new IDBFactory()
    const name = fresh()
    const { store } = await makeStore(idb, name, 'default')
    const a = await store.commit(null, { v: 'A' } as never)
    if (!a.ok) throw new Error('commit A')
    expect((await stateOf(store)).state).toEqual({ v: 'A' })
    await rawTx(idb, name, (os) => os.delete('state'))
    expect(await stateOf(store)).toEqual({ version: null, state: null })
    expect(await store.commit(a.version, { v: 'C' } as never)).toEqual({ ok: false, reason: 'conflict' })
    expect((await store.commit(null, { v: 'C' } as never)).ok).toBe(true)
    expect((await stateOf(store)).state).toEqual({ v: 'C' })
  })
})

describe('exclusive mode', () => {
  it('warm reads open no transaction and take no row', async () => {
    const idb = new IDBFactory()
    const name = fresh()
    const w = watch(name)
    const { store, rows, perf } = await makeStore(idb, name, 'exclusive')
    const a = await store.commit(null, { v: 'A' } as never)
    if (!a.ok) throw new Error('commit A')
    const before = { ...w }
    for (let i = 0; i < 5; i++) expect(await stateOf(store)).toEqual({ version: a.version, state: { v: 'A' } })
    expect([w.readonly - before.readonly, w.readwrite - before.readwrite, rows()]).toEqual([0, 0, 0])
    expect(perf.snapshot().counts['store.read']).toBe(5)
  })

  it('a foreign write (a broken exclusivity) ends in a conflict; the next read takes the row and a retry keeps its content', async () => {
    const idb = new IDBFactory()
    const name = fresh()
    const { store, rows } = await makeStore(idb, name, 'exclusive')
    const a = await store.commit(null, { v: 'A', kept: [] } as never)
    if (!a.ok) throw new Error('commit A')
    await stateOf(store)
    const b = await rawPut(idb, name, { v: 'B', kept: ['from B'] })
    // before the conflict the read may be stale here: nothing is asserted about it
    await stateOf(store)
    expect(await store.commit(a.version, { v: 'C', kept: [] } as never)).toEqual({ ok: false, reason: 'conflict' })
    const r0 = rows()
    const snap = await store.read()
    expect(rows() - r0).toBe(1)
    expect([snap.version, snap.state]).toEqual([b, { v: 'B', kept: ['from B'] }])
    const retry = { ...(snap.state as { kept: string[] }), v: 'C' }
    const c = await store.commit(snap.version, retry as never)
    expect(c.ok).toBe(true)
    expect((await stateOf(store)).state).toEqual({ v: 'C', kept: ['from B'] })
  })

  it('a closed store rejects warm reads and commits', async () => {
    const { store } = await makeStore(new IDBFactory(), fresh(), 'exclusive')
    await store.commit(null, { v: 'A' } as never)
    await stateOf(store)
    store.close()
    await expect(store.read()).rejects.toBeInstanceOf(StoreSealedError)
    await expect(store.commit(null, { v: 'B' } as never)).rejects.toBeInstanceOf(StoreSealedError)
  })

  it('a deletion of its database waits for the store to close; the store then rejects and the deletion completes', async () => {
    const idb = new IDBFactory()
    const name = fresh()
    const { store } = await makeStore(idb, name, 'exclusive')
    const a = await store.commit(null, { v: 'A' } as never)
    if (!a.ok) throw new Error('commit A')
    await stateOf(store)
    let blocked = false
    let deleted = false
    const q = idb.deleteDatabase(name)
    q.onblocked = () => (blocked = true)
    const gone = new Promise<void>((resolve, reject) => {
      q.onsuccess = () => ((deleted = true), resolve())
      q.onerror = () => reject(q.error)
    })
    for (let i = 0; i < 5 && !blocked; i++) await new Promise((r) => setTimeout(r, 0))
    // the open connection holds the deletion back: the database and its row are still there
    expect([blocked, deleted]).toEqual([true, false])
    expect(await stateOf(store)).toEqual({ version: a.version, state: { v: 'A' } })
    store.close()
    await gone
    await expect(store.read()).rejects.toBeInstanceOf(StoreSealedError)
    expect(await idb.databases()).toEqual([])
  })

  it('a late commit after seal and close never recreates a deleted database (review 420 R1-2)', async () => {
    const idb = new IDBFactory()
    const name = fresh()
    const real = await realSealer
    let release!: () => void
    const barrier = new Promise<void>((r) => (release = r))
    let slow = false
    const seal = { sealed: false }
    const { store } = await makeStore(idb, name, 'exclusive', { seal, sealer: { ...real, sealText: async (a, t) => (slow && (await barrier), real.sealText(a, t)) } })
    const first = await store.commit(null, { v: 1 } as never)
    if (!first.ok) throw new Error('commit')
    await stateOf(store)
    slow = true
    const late = store.commit(first.version, { v: 2 } as never)
    seal.sealed = true
    store.close()
    await new Promise<void>((resolve, reject) => {
      const q = idb.deleteDatabase(name)
      q.onsuccess = () => resolve()
      q.onerror = () => reject(q.error)
    })
    const rejected = expect(late).rejects.toThrow('sealed')
    release()
    await rejected
    await expect(store.read()).rejects.toBeInstanceOf(StoreSealedError)
    expect(await idb.databases()).toEqual([])
  })
})

// ── the cache ends ─────────────────────────────────────────────────────────────────────────────────

describe.each(MODES)('a failed commit (%s)', (mode) => {
  for (const when of ['before', 'after'] as const)
    for (const base of ['initialised', 'empty'] as const)
      it(`fails ${when} the write on a store ${base === 'empty' ? 'not yet initialised' : 'with a state'}: the next read takes the row and returns what is stored`, async () => {
        const idb = new IDBFactory()
        const name = fresh()
        const w = watch(name)
        const { store, rows } = await makeStore(idb, name, mode)
        let version: string | null = null
        if (base === 'initialised') {
          const a = await store.commit(null, { v: 'A' } as never)
          if (!a.ok) throw new Error('commit A')
          version = a.version
          await stateOf(store)
        }
        w.fail = when
        await expect(store.commit(version, { v: 'B' } as never)).rejects.toThrow()
        const r0 = rows()
        const snap = await stateOf(store)
        expect(rows() - r0, 'the read after the failure took the row').toBe(1)
        if (when === 'before') expect(snap).toEqual({ version, state: base === 'empty' ? null : { v: 'A' } })
        else {
          // the write landed: its state under the token the row carries, which the commit never returned
          expect(snap.state).toEqual({ v: 'B' })
          expect(snap.version).not.toBe(version)
          expect((await store.commit(snap.version, { v: 'C' } as never)).ok).toBe(true)
          expect((await stateOf(store)).state).toEqual({ v: 'C' })
        }
      })
})

describe.each(MODES)('a lost connection (%s)', (mode) => {
  it('retires the store: reads and commits reject, nothing is answered from memory', async () => {
    const idb = new IDBFactory()
    const name = fresh()
    const w = watch(name)
    const { store } = await makeStore(idb, name, mode)
    const a = await store.commit(null, { v: 'A' } as never)
    if (!a.ok) throw new Error('commit A')
    await stateOf(store)
    // the browser closes the connection (site data cleared, storage failure): the close event
    const db = w.db!
    db.close()
    db.onclose?.call(db, new Event('close'))
    await expect(store.read()).rejects.toBeInstanceOf(StoreSealedError)
    await expect(store.commit(a.version, { v: 'B' } as never)).rejects.toBeInstanceOf(StoreSealedError)
    // a new opening starts from the row
    expect((await stateOf((await makeStore(idb, name, mode)).store)).state).toEqual({ v: 'A' })
  })
})

// ── a cold read that overlaps another event of the same instance ───────────────────────────────────

type Overlap = 'commit' | 'conflict' | 'commit-error' | 'close'
describe.each(MODES)('a cold read paused in decryption (%s)', (mode) => {
  for (const overlap of ['commit', 'conflict', 'commit-error', 'close'] as const satisfies readonly Overlap[])
    for (const release of ['before the event ends', 'after the event ends'] as const)
      it(`across ${overlap}, released ${release}: the late read never installs its older text`, async () => {
        const idb = new IDBFactory()
        const name = fresh()
        const w = watch(name)
        const a = await rawPut(idb, name, { v: 'A' })
        const { sealer, g } = gatedSealer(await realSealer)
        const { store, rows } = await makeStore(idb, name, mode, { sealer })
        let open!: () => void
        g.gate = new Promise<void>((r) => (open = r))
        const late = store.read()
        while (g.entered === 0) await new Promise((r) => setTimeout(r, 0))
        g.gate = null
        // the event, with the read paused in decryption of A
        let foreign: string | null = null
        const event = (async () => {
          if (overlap === 'commit') return store.commit(a, { v: 'B' } as never)
          if (overlap === 'conflict') {
            foreign = await rawPut(idb, name, { v: 'F' })
            return store.commit(a, { v: 'B' } as never)
          }
          if (overlap === 'commit-error') {
            w.fail = 'before'
            return store.commit(a, { v: 'B' } as never).catch((e: unknown) => e)
          }
          store.close()
          return null
        })()
        if (release === 'before the event ends') open()
        const outcome = await event
        if (release === 'after the event ends') open()
        // the late read may return its own snapshot: that is A
        const own = await late
        expect([own.version, own.state]).toEqual([a, { v: 'A' }])
        if (overlap === 'close') {
          await expect(store.read()).rejects.toBeInstanceOf(StoreSealedError)
          return
        }
        const r0 = rows()
        const next = await stateOf(store)
        if (overlap === 'commit') {
          const b = outcome as Awaited<ReturnType<HolderStore['commit']>>
          if (!b.ok) throw new Error('commit B')
          expect(next).toEqual({ version: b.version, state: { v: 'B' } })
        } else if (overlap === 'conflict') {
          expect(outcome).toEqual({ ok: false, reason: 'conflict' })
          expect(next).toEqual({ version: foreign, state: { v: 'F' } })
          expect(rows() - r0, 'the read after the conflict took the row').toBe(1)
        } else {
          expect(outcome).toBeInstanceOf(Error)
          expect(next).toEqual({ version: a, state: { v: 'A' } })
          expect(rows() - r0, 'the read after the failed commit took the row').toBe(1)
        }
      })
})

// ── the host opens the store exclusive only under a real lock ──────────────────────────────────────

const T0 = Date.parse('2026-12-20T10:00:00Z')
const keys = () => ({ rootIkm: new Uint8Array(64).fill(1), dek: new Uint8Array(32).fill(2) })
/** a LockManager of one tab: `ifAvailable` grants the lock when it is free */
function oneTabLocks() {
  let held = false
  return {
    request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<void>) => {
      if (held) return cb(null)
      held = true
      try {
        return await cb({ name: 'wot-v3-holder' })
      } finally {
        held = false
      }
    },
  } as unknown as LockManager
}

describe('the host', () => {
  const hostWith = (locks: LockManager | null) => {
    const perf = createPerfProbe()
    const host = rltpHolderHost({ ceremony: 'card', idb: new IDBFactory(), clock: virtualClock(T0, 'UTC'), entropy: fakeEntropy(620), transport: unconfiguredTransport(), writer: webLockWriter(locks), perf, publish: () => {}, emit: () => {}, onCurrent: () => {} })
    const counts = () => perf.snapshot().counts
    /** reads of the holder in use, after the opening came to rest */
    const reads = async (k: number) => {
      const s = host.current()
      if (!s) throw new Error('no opening in use')
      await s.idle()
      perf.reset()
      for (let i = 0; i < k; i++) await s.inboxSize()
      return { read: counts()['store.read'] ?? 0, row: counts()['store.read.row'] ?? 0 }
    }
    return { host, perf, counts, reads }
  }

  it('with a real exclusive lock the holder store answers reads from memory', async () => {
    const { host, reads } = hostWith(oneTabLocks())
    const a = await host.open('real', keys())
    if (a.kind !== 'ok') throw new Error('open')
    host.activate?.(a.holder)
    const r = await reads(3)
    expect(r.read).toBeGreaterThanOrEqual(3)
    expect(r.row).toBe(0)
    await host.close(a.holder)
  })

  it('without the Locks API (a lock granted locally) every read takes the row', async () => {
    const { host, reads } = hostWith(null)
    const a = await host.open('local', keys())
    if (a.kind !== 'ok') throw new Error('open')
    host.activate?.(a.holder)
    const r = await reads(3)
    expect(r.read).toBeGreaterThanOrEqual(3)
    expect(r.row).toBe(r.read)
    await host.close(a.holder)
  })

  it('a staged restore beside the old holder opens its own store cold, and both answer from memory afterwards', async () => {
    const { host, perf, counts, reads } = hostWith(oneTabLocks())
    // the staged namespace has a stored state already (as a restore that ran before a restart)
    const before = await host.open('staged', keys())
    if (before.kind !== 'ok') throw new Error('open staged before')
    await host.close(before.holder)
    // the lock goes a few turns after the last close
    await new Promise((r) => setTimeout(r, 0))
    const old = await host.open('old', keys())
    if (old.kind !== 'ok') throw new Error('open old')
    host.activate?.(old.holder)
    await reads(1)
    perf.reset()
    const staged = await host.open('staged', keys())
    if (staged.kind !== 'ok') throw new Error('open staged')
    // the staged opening's first read found nothing held: it took its own row and opened its blob
    expect(counts()['store.read.row'] ?? 0).toBeGreaterThanOrEqual(1)
    expect(counts()['store.read.opened'] ?? 0).toBeGreaterThanOrEqual(1)
    expect(await reads(2)).toMatchObject({ row: 0 })
    host.activate?.(staged.holder)
    expect(await reads(2)).toMatchObject({ row: 0 })
    await host.close(old.holder)
    await host.close(staged.holder)
  })
})

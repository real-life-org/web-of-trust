// @vitest-environment node
// The library's own store contract (storeContract) against the IndexedDB store, plus what the
// contract does not cover: sealed at rest, bound to its database name, sealable per generation.
import { describe, expect, it, test } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { storeContract } from '../../src/adapters/rltp/testing'
import { idbHolderStore } from '../../src/adapters/rltp/store-idb'
import { createSealer } from '../../src/adapters/rltp/sealed'
import { StoreSealedError } from '../../src/adapters/rltp/idb'

const dek = new Uint8Array(32).fill(7)
let n = 0
const make = async (idb = new IDBFactory(), name = 'wot-v3-holder-t', seal = { sealed: false }) =>
  idbHolderStore({ idb, name, sealer: await createSealer(dek), uuid: () => crypto.randomUUID(), seal })

describe('store contract', () => {
  storeContract(() => make(new IDBFactory(), `wot-v3-holder-${++n}`), {
    test: (name, fn) => test(name, fn),
    assert: { equal: (a, b, m) => expect(a, m).toEqual(b), ok: (v, m) => expect(v, m).toBeTruthy() },
  })
})

describe('idb holder store', () => {
  it('keeps the state only sealed and reads it back after reopening', async () => {
    const idb = new IDBFactory()
    const s = await make(idb)
    const r = await s.commit(null, { secret: 'plain text' } as never)
    expect(r.ok).toBe(true)
    s.close()
    const raw = await new Promise<unknown>((resolve) => {
      const o = idb.open('wot-v3-holder-t', 1)
      o.onsuccess = () => {
        const g = o.result.transaction('holder').objectStore('holder').get('state')
        g.onsuccess = () => resolve(g.result)
      }
    })
    expect(JSON.stringify(raw)).not.toContain('plain text')
    const again = await make(idb)
    expect((await again.read()).state).toEqual({ secret: 'plain text' })
  })

  it('a blob does not open under another database name', async () => {
    const idb = new IDBFactory()
    const a = await make(idb, 'wot-v3-holder-a')
    await a.commit(null, { x: 1 } as never)
    a.close()
    // copy the row into another namespace
    await new Promise<void>((resolve) => {
      const o = idb.open('wot-v3-holder-a', 1)
      o.onsuccess = () => {
        const g = o.result.transaction('holder').objectStore('holder').get('state')
        g.onsuccess = () => {
          const row = g.result
          o.result.close()
          const p = idb.open('wot-v3-holder-b', 1)
          p.onupgradeneeded = () => p.result.createObjectStore('holder')
          p.onsuccess = () => {
            const tx = p.result.transaction('holder', 'readwrite')
            tx.objectStore('holder').put(row, 'state')
            tx.oncomplete = () => resolve()
          }
        }
      }
    })
    const b = await make(idb, 'wot-v3-holder-b')
    await expect(b.read()).rejects.toThrow()
  })

  it('a read under the version held in memory opens no blob and parses nothing until the state is read', async () => {
    const real = await createSealer(dek)
    let opened = 0
    const sealer = { ...real, openText: (a: string, b: Parameters<typeof real.openText>[1]) => (opened++, real.openText(a, b)) }
    const idb = new IDBFactory()
    const s = idbHolderStore({ idb, name: 'wot-v3-holder-v', sealer, uuid: () => crypto.randomUUID(), seal: { sealed: false } })
    const c = await s.commit(null, { a: 1 } as never)
    if (!c.ok) throw new Error('commit')
    const parse = JSON.parse
    let parses = 0
    JSON.parse = ((...a: Parameters<typeof parse>) => (parses++, parse(...a))) as typeof JSON.parse
    try {
      const snap = await s.read()
      expect(snap.version).toBe(c.version)
      expect([opened, parses]).toEqual([0, 0])
      expect(snap.state).toEqual({ a: 1 })
      expect(snap.state).toBe(snap.state)
      expect(parses).toBe(1)
      expect((await s.read()).state).not.toBe(snap.state)
    } finally {
      JSON.parse = parse
    }
    // another opening of the same database holds nothing in memory: it opens the blob once
    const t = idbHolderStore({ idb, name: 'wot-v3-holder-v', sealer, uuid: () => crypto.randomUUID(), seal: { sealed: false } })
    expect((await t.read()).state).toEqual({ a: 1 })
    expect(opened).toBe(1)
  })

  it('a commit by an earlier release of the app is read at once: the version comes from the row, never from what is held (review of #620)', async () => {
    const idb = new IDBFactory()
    const mine = await make(idb, 'wot-v3-holder-two')
    const a = await mine.commit(null, { v: 'A' } as never)
    if (!a.ok) throw new Error('commit A')
    expect((await mine.read()).state).toEqual({ v: 'A' })
    // an earlier release of the app commits B over A: it writes the row and nothing beside it
    const b = { version: crypto.randomUUID() }
    const blob = await (await createSealer(dek)).sealText('wot-v3-holder-two', JSON.stringify({ v: 'B' }))
    await new Promise<void>((resolve, reject) => {
      const o = idb.open('wot-v3-holder-two', 1)
      o.onsuccess = () => {
        const tx = o.result.transaction('holder', 'readwrite')
        tx.objectStore('holder').put({ version: b.version, blob }, 'state')
        tx.oncomplete = () => (o.result.close(), resolve())
        tx.onerror = () => reject(tx.error)
      }
    })
    const snap = await mine.read()
    expect([snap.version, snap.state]).toEqual([b.version, { v: 'B' }])
    expect(await mine.commit(a.version, { v: 'C' } as never)).toEqual({ ok: false, reason: 'conflict' })
    const c = await mine.commit(b.version, { v: 'C' } as never)
    expect(c.ok && (await mine.read()).state).toEqual({ v: 'C' })
  })

  it('after the seal no commit starts', async () => {
    const seal = { sealed: false }
    const s = await make(new IDBFactory(), 'wot-v3-holder-s', seal)
    await s.commit(null, { a: 1 } as never)
    seal.sealed = true
    const { version } = await s.read()
    await expect(s.commit(version, { a: 2 } as never)).rejects.toBeInstanceOf(StoreSealedError)
    expect((await s.read()).state).toEqual({ a: 1 })
  })
})

describe('the database cannot be opened for a while', () => {
  /** a store with a state, whose factory refuses the next `fails` openings, each after a turn; how often
   *  the factory was asked, and the connections it gave (with whether close() was called on them) */
  const refusing = async (fails: number, how: 'an error event' | 'a throw' | 'blocked' = 'an error event') => {
    const idb = new IDBFactory()
    const first = await make(idb)
    const c = await first.commit(null, { v: 'A' } as never)
    if (!c.ok) throw new Error('commit A')
    first.close()
    const real = idb.open.bind(idb)
    const at = { fails, asked: 0, given: [] as Array<{ db: IDBDatabase; closed: boolean }> }
    idb.open = ((name: string, version?: number) => {
      at.asked++
      if (at.fails > 0) {
        at.fails--
        if (how === 'a throw') throw new Error('transient')
        const r: { error: Error; onerror?: () => void; onblocked?: () => void } = { error: new Error('transient') }
        setTimeout(() => (how === 'blocked' ? r.onblocked : r.onerror)?.())
        return r
      }
      const r = real(name, version)
      r.addEventListener('success', () => {
        const given = { db: r.result as unknown as IDBDatabase, closed: false }
        const close = r.result.close.bind(r.result)
        r.result.close = () => ((given.closed = true), close())
        at.given.push(given)
      })
      return r
    }) as IDBFactory['open']
    return { s: await make(idb), version: c.version, at }
  }
  const TRANSIENT = /transient|is blocked/

  it.each(['an error event', 'a throw', 'blocked'] as const)('the first opening fails (%s): the next call opens anew and reads, a commit too', async (how) => {
    const { s, at } = await refusing(1, how)
    await expect(s.read()).rejects.toThrow(TRANSIENT)
    expect((await s.read()).state).toEqual({ v: 'A' })
    expect(at.asked).toBe(2)
    const again = await refusing(1, how)
    await expect(again.s.commit(again.version, { v: 'B' } as never)).rejects.toThrow(TRANSIENT)
    expect((await again.s.commit(again.version, { v: 'B' } as never)).ok).toBe(true)
    expect((await again.s.read()).state).toEqual({ v: 'B' })
    expect(again.at.asked).toBe(2)
  })

  it('two calls during one failing opening both fail on it; the third opens anew', async () => {
    const { s, at } = await refusing(1)
    const both = await Promise.allSettled([s.read(), s.read()])
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(at.asked).toBe(1)
    expect((await s.read()).state).toEqual({ v: 'A' })
    expect(at.asked).toBe(2)
  })

  it('a retry started at once by the first call that fails is kept while the others still learn of the failure: all retries share it', async () => {
    const { s, at } = await refusing(1)
    const retried = () => s.read().catch(() => s.read())
    const all = await Promise.all([retried(), retried(), retried()])
    expect(all.map((r) => r.state)).toEqual([{ v: 'A' }, { v: 'A' }, { v: 'A' }])
    await s.read()
    expect(at.asked).toBe(2)
  })

  it.each(['during', 'after'] as const)('closed %s the failing opening: it stays closed and opens nothing again', async (when) => {
    const { s, version, at } = await refusing(1)
    const failed = expect(s.read()).rejects.toThrow('transient')
    expect(at.asked).toBe(1)
    if (when === 'after') await failed
    s.close()
    await failed
    await expect(s.read()).rejects.toBeInstanceOf(StoreSealedError)
    await expect(s.commit(version, { v: 'B' } as never)).rejects.toBeInstanceOf(StoreSealedError)
    expect(at.asked).toBe(1)
  })

  it('closed during the second opening, which then succeeds: its connection is closed and keeps no handler', async () => {
    const { s, at } = await refusing(1)
    await expect(s.read()).rejects.toThrow('transient')
    const pending = s.read().catch(() => undefined)
    expect([at.asked, at.given.length]).toEqual([2, 0])
    s.close()
    await pending
    expect(at.given.map((g) => [g.closed, g.db.onclose])).toEqual([[true, null]])
    await expect(s.read()).rejects.toBeInstanceOf(StoreSealedError)
    expect(at.asked).toBe(2)
  })
  it('an opening answered as blocked that succeeds after all leaves no connection behind: the database can be deleted', async () => {
    const idb = new IDBFactory()
    const first = await make(idb)
    const c = await first.commit(null, { v: 'A' } as never)
    if (!c.ok) throw new Error('commit A')
    first.close()
    const real = idb.open.bind(idb)
    let asked = 0
    let late: Promise<void> = Promise.resolve()
    idb.open = ((name: string, version?: number) => {
      const r = real(name, version)
      // the first real request is told it is blocked before it succeeds, and then succeeds as it would have
      if (asked++ === 0) {
        late = new Promise((resolve) => r.addEventListener('success', () => resolve()))
        queueMicrotask(() => r.onblocked?.(new Event('blocked') as IDBVersionChangeEvent))
      }
      return r
    }) as IDBFactory['open']
    const s = await make(idb)
    await expect(s.read()).rejects.toThrow(/is blocked/)
    await late
    expect(await s.read()).toMatchObject({ version: c.version })
    s.close()
    const outcome = await new Promise<string>((resolve) => {
      const d = idb.deleteDatabase('wot-v3-holder-t')
      d.onsuccess = () => resolve('deleted')
      d.onerror = () => resolve('error')
      d.onblocked = () => resolve('blocked')
    })
    expect(outcome).toBe('deleted')
  })
})

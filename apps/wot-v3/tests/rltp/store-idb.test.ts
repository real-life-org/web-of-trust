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

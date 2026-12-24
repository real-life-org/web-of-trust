// @vitest-environment node
// The record store (record-store-idb.ts) against a database someone else wrote into: what stands in the clear beside
// the sealed content decides nothing. Every sequence compares the whole database, record by record, before and after.
import { describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { RecordStoreError, type RecordChange, type RecordStore } from '@real-life/trust-protocol'
import { ROW_FRAME } from '../../src/adapters/rltp/record-pages'
import { checkPages, LOCK, stock as stockOn } from './record-store-idb.driver'

vi.setConfig({ testTimeout: 120_000 })

type Row = { key: string; value: string }
type PageRecord = { blob: { iv: Uint8Array; ct: Uint8Array }; n: number; size: number }
const stock = () => stockOn(new IDBFactory() as never, IDBKeyRange as never)
type Stock = Awaited<ReturnType<typeof stock>>
const write = (head: string, parts: Omit<Extract<RecordChange, { kind: 'write' }>, 'kind' | 'head'> = {}): RecordChange => ({ kind: 'write', head, ...parts })
const ok = async (p: ReturnType<RecordStore['commit']>): Promise<string> => {
  const r = await p
  if (!r.ok) throw new Error(`commit: ${r.reason}`)
  return r.version
}
const key = (i: number) => `c/${String(i).padStart(4, '0')}`
const sized = (k: string, size: number, c = 'x'): Row => ({ key: k, value: c.repeat(size - k.length - ROW_FRAME) })
const rowsOf = (n: number, size = 1024): Row[] => Array.from({ length: n }, (_, i) => sized(key(i), size))
/** how a call ended, short: the kind of its error, or that it answered */
const end = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'answered',
    (e: unknown) => (e instanceof RecordStoreError ? e.code : `${(e as Error).name}: ${(e as Error).message}`),
  )
const everything = (s: Stock) => s.connect().scan({ from: '-', limit: 500 })

/** `n` rows of 1 KiB, fourteen to a page: their stock, its token, and where its pages stand */
const paged = async (n = 40) => {
  const s = await stock()
  const v = await ok(s.connect().commit(null, { kind: 'create', head: 'h', lock: LOCK, put: rowsOf(n) }))
  const at = (await s.pages()).map((p) => p.low)
  expect(at.length).toBe(Math.ceil(n / 14))
  const change = async (low: string, f: (r: PageRecord) => unknown) => {
    const rec = (await s.raw((os) => os.get(['p', low]))) as PageRecord
    await s.raw((os) => void os.put(f(rec), ['p', low]))
  }
  return { s, v, at, change }
}
/** the same rows staged beside a one value: a move in progress */
const moving = async (n = 40) => {
  const s = await stock()
  const old = s.oldPort()
  if (!(await old.commit(null, { codec: 1 } as never)).ok) throw new Error('old port')
  old.close()
  const h = (await s.connect().readHead()) as { version: string }
  const v = await ok(s.connect().commit(h.version, { kind: 'stage', progress: 'p', put: rowsOf(n) }))
  const at = (await s.pages()).map((p) => p.low)
  const change = async (low: string, f: (r: PageRecord) => unknown) => {
    const rec = (await s.raw((os) => os.get(['p', low]))) as PageRecord
    await s.raw((os) => void os.put(f(rec), ['p', low]))
  }
  return { s, v, at, change }
}

describe('the number and size of rows in the clear on a page', () => {
  const forged: Array<[what: string, f: (r: PageRecord) => PageRecord]> = [
    ['n 0', (r) => ({ ...r, n: 0 })],
    ['n 0 and size 0', (r) => ({ ...r, n: 0, size: 0 })],
    ['n 1, as of a large row', (r) => ({ ...r, n: 1 })],
    ['n larger than it is', (r) => ({ ...r, n: r.n + 1000 })],
    ['size 0', (r) => ({ ...r, size: 0 })],
    ['size one less', (r) => ({ ...r, size: r.size - 1 })],
    ['size over every limit', (r) => ({ ...r, size: 1e9 })],
  ]
  const places = [
    ['first', 0],
    ['middle', 1],
    ['last', 2],
  ] as const
  // the rows of page p are key(14 * p) on; a row lost in any of the three pages makes the commit look at all of them
  const cases = forged.flatMap(([what, f]) => places.flatMap(([place, i]) => [0, 1, 2].map((lost) => [`${what}, on the ${place} page, a row deleted in page ${lost}${lost === i ? ' (the same)' : ', none in it'}`, f, i, lost] as const)))
  it.each(cases)('%s: damaged, the database as it was', async (_name, f, i, lost) => {
    const x = await paged()
    await x.change(x.at[i]!, f)
    const before = await x.s.dump()
    expect(await end(x.s.connect().commit(x.v, write('h2', { del: [key(14 * lost)] })))).toBe('damaged')
    expect(await x.s.dump()).toBe(before)
    expect(await end(everything(x.s))).toBe('damaged')
  })

  it.each(forged)('%s: every kind of commit that looks at the page is damaged, also the end of a move that deletes every row', async (_what, f) => {
    const x = await paged()
    await x.change(x.at[1]!, f)
    const y = await moving()
    await y.change(y.at[1]!, f)
    const commits: Array<[typeof x, RecordChange]> = [
      [x, write('h2', { put: [sized(key(15), 5000)] })],
      [x, write('h2', { put: [sized(key(3), 100)] })],
      [x, write('h2', { add: [{ key: `${key(15)}/x`, value: 'x' }] })],
      [x, write('h2', { add: [{ key: key(15), value: 'x' }] })],
      [y, { kind: 'stage', progress: 'p2', del: [key(0)] }],
      [y, { kind: 'discard', progress: 'p2', del: [key(0)] }],
      [y, { kind: 'discard', progress: null, del: rowsOf(40).map((r) => r.key) }],
      // the second page is the one more it opens to see that rows remain
      [y, { kind: 'discard', progress: null, del: [key(0)] }],
      [y, { kind: 'activate', head: 'h', lock: LOCK, del: [key(0)] }],
    ]
    for (const [z, c] of commits) {
      const before = await z.s.dump()
      expect(await end(z.s.connect().commit(z.v, c)), JSON.stringify(c).slice(0, 80)).toBe('damaged')
      expect(await z.s.dump()).toBe(before)
    }
  })

  it('a page the commit does not look at stays as it is, forged count and all, and is found by whoever reads it', async () => {
    const x = await paged(14 * 9)
    await x.change(x.at[7]!, (r) => ({ ...r, n: 0 }))
    const rec = () => x.s.raw((os) => os.get(['p', x.at[7]!]))
    const before = JSON.stringify(await rec())
    await ok(x.s.connect().commit(x.v, write('h2', { del: [key(0)] })))
    expect(JSON.stringify(await rec())).toBe(before)
    expect(await end(everything(x.s))).toBe('damaged')
  })

  it('the end of a move: refused while a row remains, in a page its keys name or in another; a page more than were opened is damage', async () => {
    const all = rowsOf(40).map((r) => r.key)
    for (const del of [all.slice(1), all.slice(0, 39), all.slice(14), []]) {
      const x = await moving()
      const before = await x.s.dump()
      expect(await end(x.s.connect().commit(x.v, { kind: 'discard', progress: null, del }))).toContain('TypeError')
      expect(await x.s.dump()).toBe(before)
    }
    const y = await moving()
    // put in between the commit's reading and its transaction
    const hold = y.s.driver.hold!('commit')
    const p = (y.s.driver.connect() as RecordStore).commit(y.v, { kind: 'discard', progress: null, del: all })
    await hold.reached
    const rec = await y.s.raw((os) => os.get(['p', y.at[1]!]))
    await y.s.raw((os) => void os.put(rec, ['p', 'zzz']))
    const before = await y.s.dump()
    hold.release()
    expect(await end(p)).toBe('damaged')
    expect(await y.s.dump()).toBe(before)
    await y.s.raw((os) => void os.delete(['p', 'zzz']))
    await ok(y.s.connect().commit(y.v, { kind: 'discard', progress: null, del: all }))
    expect((await y.s.connect().readHead()).kind).toBe('legacy')
    expect(await y.s.pages()).toEqual([])
  })
})

describe('a record changed between a commit\'s reading and its transaction, under the same token', () => {
  const swaps: Array<[what: string, low: number, f: (r: PageRecord) => PageRecord]> = [
    ['the sealed bytes, the iv as it was', 1, (r) => ({ ...r, blob: { iv: r.blob.iv, ct: r.blob.ct.map((b, i) => (i === 40 ? b ^ 1 : b)) as Uint8Array } })],
    ['the count', 1, (r) => ({ ...r, n: r.n + 1 })],
    ['the size', 1, (r) => ({ ...r, size: r.size + 1 })],
  ]
  it.each(swaps)('%s: damaged, nothing written over it', async (_what, i, f) => {
    const x = await paged()
    const hold = x.s.driver.hold!('commit')
    const p = (x.s.driver.connect() as RecordStore).commit(x.v, write('h2', { put: [{ key: key(15), value: 'new' }] }))
    await hold.reached
    await x.change(x.at[i]!, f)
    const before = await x.s.dump()
    hold.release()
    expect(await end(p)).toBe('damaged')
    expect(await x.s.dump()).toBe(before)
  })
  it('a page put in after the last page the commit replaces, inside its range: damaged, nothing written', async () => {
    const x = await paged()
    const hold = x.s.driver.hold!('commit')
    const p = (x.s.driver.connect() as RecordStore).commit(x.v, write('h2', { put: [{ key: key(39), value: 'new' }] }))
    await hold.reached
    const rec = await x.s.raw((os) => os.get(['p', x.at[1]!]))
    await x.s.raw((os) => void os.put(rec, ['p', key(38)]))
    const before = await x.s.dump()
    hold.release()
    expect(await end(p)).toBe('damaged')
    expect(await x.s.dump()).toBe(before)
  })
  it('the sealed bytes of the head, its iv as it was: damaged, nothing written', async () => {
    const x = await paged()
    const hold = x.s.driver.hold!('commit')
    const p = (x.s.driver.connect() as RecordStore).commit(x.v, write('h2'))
    await hold.reached
    const head = (await x.s.raw((os) => os.get(['m', 'head']))) as { blob: { iv: Uint8Array; ct: Uint8Array } }
    await x.s.raw((os) => void os.put({ ...head, blob: { iv: head.blob.iv, ct: head.blob.ct.map((b) => b ^ 1) } }, ['m', 'head']))
    const before = await x.s.dump()
    hold.release()
    expect(await end(p)).toBe('damaged')
    expect(await x.s.dump()).toBe(before)
  })
})

it('the pages after a commit beside untouched neighbours keep the rules', async () => {
  const x = await paged(14 * 9)
  await ok(x.s.connect().commit(x.v, write('h2', { del: Array.from({ length: 30 }, (_, i) => key(20 + i)) })))
  checkPages(await x.s.pages())
})

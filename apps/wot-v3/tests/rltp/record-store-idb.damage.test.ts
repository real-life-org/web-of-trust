// @vitest-environment node
// The record store (record-store-idb.ts) against a database someone else wrote into: what stands in the clear beside
// the sealed content decides nothing. Every sequence compares the whole database, record by record, before and after.
import { describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { RecordStoreError, type RecordChange, type RecordStore } from '@real-life/trust-protocol'
import { encodePage, ROW_FRAME } from '../../src/adapters/rltp/record-pages'
import { idbRecordStore } from '../../src/adapters/rltp/record-store-idb'
import type { Sealer } from '../../src/adapters/rltp/sealed'
import { checkPages, LOCK, realClock, stock as stockOn } from './record-store-idb.driver'

vi.setConfig({ testTimeout: 30_000 })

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

  it.each(forged)('%s: a walk with a read-ahead answers the rows before the page and says damaged at it; so do short scans', async (_what, f) => {
    const x = await paged(14 * 30)
    await x.change(x.at[20]!, f)
    for (const limit of [100, 10]) {
      const a = x.s.connect()
      let rows = 0
      let last: string | undefined
      for (;;) {
        const r = await a.scan(last === undefined ? { from: 'c/', limit } : { from: 'c/', after: last, limit }, x.v).catch((e: unknown) => (e as RecordStoreError).code)
        if (typeof r === 'string') {
          expect(r).toBe('damaged')
          break
        }
        if (!r.ok || !r.more || !r.rows.every((y, i) => y.key === key(rows + i))) throw new Error('not the rows of this scan')
        rows += r.rows.length
        last = r.rows[r.rows.length - 1]!.key
      }
      // the page begins at row 280; a scan looks one row past its last to answer `more`, so the last one before it may fail
      expect(rows).toBeGreaterThanOrEqual(280 - limit)
      expect(rows).toBeLessThanOrEqual(280)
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
    // an empty page among others, which no commit leaves: the one more it opens holds no row, and more pages stand
    const z = await moving()
    const [low, high] = [z.at[1]!, z.at[2]!]
    const blob = await z.s.sealer.sealBytes(`${z.s.layout}\u0000${z.s.name}\u0000page\u0000${low}`, encodePage(high, []))
    await z.change(low, () => ({ blob, n: 0, size: 0 }))
    const was = await z.s.dump()
    expect(await end(z.s.connect().commit(z.v, { kind: 'discard', progress: null, del: all.slice(0, 14) }))).toBe('damaged')
    expect(await z.s.dump()).toBe(was)
    await ok(y.s.connect().commit(y.v, { kind: 'discard', progress: null, del: all }))
    expect((await y.s.connect().readHead()).kind).toBe('legacy')
    expect(await y.s.pages()).toEqual([])
  })
})

describe('the other fields in the clear, forged to a value of their kind', () => {
  const calls = (s: Stock, v: string, kind: 'records' | 'moving'): Array<() => Promise<unknown>> => [
    () => s.connect().readHead(),
    () => s.connect().get([key(15)]),
    () => s.connect().get([key(15)], v),
    () => everything(s),
    ...[v, 'forged', `forged+${v.split('+')[1]}`, `${v.split('+')[0]}+forged`, null].map((token) => () => s.connect().commit(token, kind === 'records' ? write('h2', { del: [key(0)] }) : { kind: 'activate', head: 'h', lock: LOCK })),
    () => s.connect().commit(null, { kind: 'create', head: 'h', lock: LOCK }),
  ]
  const refused = async (x: { s: Stock; v: string }, kind: 'records' | 'moving', at: IDBValidKey, f: (r: Record<string, unknown>) => unknown) => {
    const rec = (await x.s.raw((os) => os.get(at))) as Record<string, unknown>
    await x.s.raw((os) => void os.put(f(rec), at))
    const before = await x.s.dump()
    const ends: string[] = []
    for (const call of calls(x.s, x.v, kind)) ends.push(await end(call()))
    expect(new Set(ends)).toEqual(new Set(['damaged']))
    expect(await x.s.dump()).toBe(before)
  }
  const unmarked = ({ version, blob }: Record<string, unknown>) => ({ version, blob })
  it('the token of a head, the meta of a move, their layouts, the mark of the lock taken off or put on the one value: damaged in every call, nothing written', async () => {
    await refused(await paged(), 'records', ['m', 'head'], (r) => ({ ...r, version: 'forged' }))
    await refused(await paged(), 'records', ['m', 'head'], (r) => ({ ...r, layout: 'record-pages/2' }))
    await refused(await paged(), 'records', 'state', unmarked)
    await refused(await moving(), 'moving', ['m', 'move'], (r) => ({ ...r, meta: 'forged' }))
    await refused(await moving(), 'moving', ['m', 'move'], (r) => ({ ...r, layout: 'record-pages/2' }))
    await refused(await moving(), 'moving', ['m', 'move'], (r) => ({ ...r, blob: null }))
    await refused(await moving(), 'moving', 'state', (r) => ({ ...r, lock: true }))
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

describe('records that have not the shape this store writes', () => {
  const iv = () => new Uint8Array(12)
  const ct = () => new Uint8Array(40)
  /** what stands where a sealed text or page should */
  const badBlobs: Array<[string, unknown]> = [
    ['null', null],
    ['a text', 'blob'],
    ['a list', [iv(), ct()]],
    ['bytes alone', ct()],
    ['no iv', { ct: ct() }],
    ['no ct', { iv: iv() }],
    ['a field more', { iv: iv(), ct: ct(), tag: 1 }],
    ['an iv of 11 bytes', { iv: new Uint8Array(11), ct: ct() }],
    ['an iv of 16 bytes', { iv: new Uint8Array(16), ct: ct() }],
    ['an iv that is a list', { iv: Array(12).fill(0), ct: ct() }],
    ['an ArrayBuffer for ct', { iv: iv(), ct: ct().buffer }],
    ['another view for ct', { iv: iv(), ct: new Uint16Array(20) }],
    ['a text for ct', { iv: iv(), ct: 'x'.repeat(40) }],
    ['a ct shorter than its tag', { iv: iv(), ct: new Uint8Array(15) }],
  ]
  type Shape = [what: string, f: (r: Record<string, unknown>) => unknown]
  const without = (r: Record<string, unknown>, field: string) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== field))
  const common: Shape[] = [
    ['null', () => null],
    ['undefined under its key', () => undefined],
    ['a number', () => 7],
    ['a text', () => 'x'],
    ['a list', (r) => Object.values(r)],
    ['a Map', (r) => new Map(Object.entries(r))],
    ['an empty object', () => ({})],
    ['a field more', (r) => ({ ...r, more: 1 })],
    ['no blob', (r) => without(r, 'blob')],
    ...badBlobs.map(([what, blob]): Shape => [`as blob: ${what}`, (r) => ({ ...r, blob })]),
  ]
  const wrong = (field: string, values: readonly unknown[]): Shape[] => [[`no ${field}`, (r) => without(r, field)], ...values.map((x): Shape => [`${field} ${typeof x} ${String(x)}`, (r) => ({ ...r, [field]: x })])]
  const counts = ['14', null, -1, 1.5, Number.NaN, Infinity, 2 ** 53]
  const PAGE: Shape[] = [...common, ...wrong('n', counts), ...wrong('size', counts)]
  const HEAD: Shape[] = [...common, ...wrong('version', [7, null]), ...wrong('layout', [7, null])]
  // a progress of null is the record a discard leaves: beside the rows of a move it is damage too
  const MOVE: Shape[] = [...common, ...wrong('meta', [7, null]), ...wrong('layout', [7, null])]
  const OLD: Shape[] = [...common, ...wrong('version', [7, null]), ['lock false', (r) => ({ ...r, lock: false })], ['lock 1', (r) => ({ ...r, lock: 1 })], ['lock undefined', (r) => ({ ...r, lock: undefined })]]

  const put = async (s: Stock, at: IDBValidKey, f: (r: Record<string, unknown>) => unknown) => {
    const rec = (await s.raw((os) => os.get(at))) as Record<string, unknown> | undefined
    await s.raw((os) => void os.put(f(rec ?? {}), at))
  }
  const reads = (s: Stock, v: string): Array<[string, () => Promise<unknown>]> => [
    ['readHead', () => s.connect().readHead()],
    ['get', () => s.connect().get([key(15)])],
    ['get at the token', () => s.connect().get([key(15)], v)],
    ['scan', () => everything(s)],
    ['short scan', () => s.connect().scan({ from: key(15), limit: 2 }, v)],
  ]
  const held = async (s: Stock, calls: ReadonlyArray<readonly [string, () => Promise<unknown>]>, answered: readonly string[] = []) => {
    const before = await s.dump()
    const got: string[] = []
    for (const [name, call] of calls) got.push(`${name}: ${await end(call())}`)
    expect(got).toEqual(calls.map(([name]) => `${name}: ${answered.includes(name) ? 'answered' : 'damaged'}`))
    expect(await s.dump()).toBe(before)
  }

  it.each(PAGE)('a page, %s: damaged in every call that reads it, nothing written', async (_what, f) => {
    const x = await paged()
    await put(x.s, ['p', x.at[1]!], f)
    const c = (change: RecordChange) => () => x.s.connect().commit(x.v, change)
    await held(
      x.s,
      [
        ...reads(x.s, x.v),
        ['commit on it', c(write('h2', { put: [{ key: key(15), value: 'new' }] }))],
        ['commit beside it', c(write('h2', { del: [key(0)] }))],
        // the head and the lock alone are what these stand on
        ['a commit of another token', async () => ((await x.s.connect().commit('another', write('h2'))) as { ok: boolean }).ok],
      ],
      ['readHead', 'a commit of another token'],
    )
  })
  it.each(HEAD)('a head, %s: damaged in every call, nothing written', async (_what, f) => {
    const x = await paged()
    await put(x.s, ['m', 'head'], f)
    await held(x.s, [
      ...reads(x.s, x.v),
      ['write', () => x.s.connect().commit(x.v, write('h2'))],
      ['write of another token', () => x.s.connect().commit('another', write('h2'))],
      ['create', () => x.s.connect().commit(null, { kind: 'create', head: 'h', lock: LOCK })],
    ])
  })
  it.each(MOVE)('a move, %s: damaged in every call, nothing written', async (_what, f) => {
    const x = await moving()
    await put(x.s, ['m', 'move'], f)
    await held(x.s, [
      ...reads(x.s, x.v),
      ['stage', () => x.s.connect().commit(x.v, { kind: 'stage', progress: 'p2' })],
      ['activate', () => x.s.connect().commit(x.v, { kind: 'activate', head: 'h', lock: LOCK })],
      ['discard', () => x.s.connect().commit(x.v, { kind: 'discard', progress: null })],
    ])
  })
  it.each(OLD)('the one value or the lock, %s: damaged in every call, nothing written', async (_what, f) => {
    const x = await moving()
    await put(x.s, 'state', f)
    await held(x.s, [...reads(x.s, x.v), ['activate', () => x.s.connect().commit(x.v, { kind: 'activate', head: 'h', lock: LOCK })]])
    const y = await paged()
    await put(y.s, 'state', f)
    await held(y.s, [...reads(y.s, y.v), ['write', () => y.s.connect().commit(y.v, write('h2'))]])
    // alone in the database: never read as an empty stock
    const z = await stock()
    await put(z, 'state', (r) => f({ version: 'v', blob: { iv: iv(), ct: ct() }, ...r }))
    await held(z, [...reads(z, 'v+o'), ['create', () => z.connect().commit(null, { kind: 'create', head: 'h', lock: LOCK })]])
  })
  it.each([
    ['a number', ['p', 5]],
    ['bytes', ['p', new Uint8Array(3)]],
    ['one part more', ['p', key(20), 'x']],
  ] as Array<[string, IDBValidKey]>)('a page under a key that is none (%s): damaged in the calls that meet it, nothing written', async (_what, at) => {
    const x = await paged()
    const rec = await x.s.raw((os) => os.get(['p', x.at[1]!]))
    await x.s.raw((os) => void os.put(rec, at))
    await held(x.s, [
      ['scan', () => everything(x.s)],
      ['commit', () => x.s.connect().commit(x.v, write('h2', { del: [key(20), key(39)] }))],
    ])
  })

  it.each(PAGE)('a page far ahead of a walk with a read-ahead, %s: the scans before it answer, the one that needs it says damaged', async (_what, f) => {
    const x = await paged(14 * 30)
    await put(x.s, ['p', x.at[20]!], f)
    let ahead = 0
    const a = x.s.connect({ ahead: () => void ahead++ })
    let after: string | undefined
    const ends: string[] = []
    for (let i = 0; i < 9 && !ends.includes('damaged'); i++)
      ends.push(
        await end(
          a.scan(after === undefined ? { from: 'c/', limit: 100 } : { from: 'c/', after, limit: 100 }, x.v).then((r) => {
            if (!r.ok || r.rows[0]!.key !== key(i * 100)) throw new Error('not the rows of this scan')
            after = r.rows[r.rows.length - 1]!.key
          }),
        ),
      )
    expect(ends).toEqual(['answered', 'answered', 'damaged'])
    expect(ahead).toBeGreaterThan(0)
  })
  it('a head and a lock that lose their shape under a walk with a read-ahead: the next scan says damaged', async () => {
    for (const at of [['m', 'head'], 'state'])
      for (const f of [() => null, (r: Record<string, unknown>) => without(r, 'blob')]) {
        const x = await paged(14 * 30)
        const a = x.s.connect()
        await a.scan({ from: 'c/', limit: 100 }, x.v)
        await a.scan({ from: 'c/', after: key(99), limit: 100 }, x.v)
        await put(x.s, at, f)
        expect(await end(a.scan({ from: 'c/', after: key(199), limit: 100 }, x.v))).toBe('damaged')
      }
  })
  it('a record that loses its shape between a commit\'s reading and its transaction: damaged, nothing written', async () => {
    for (const at of [['m', 'head'], 'state', ['p', '']])
      for (const f of [() => null, (r: Record<string, unknown>) => without(r, 'blob'), () => undefined]) {
        const x = await paged()
        const hold = x.s.driver.hold!('commit')
        const p = (x.s.driver.connect() as RecordStore).commit(x.v, write('h2', { put: [{ key: key(1), value: 'new' }] }))
        await hold.reached
        await put(x.s, at, f)
        const before = await x.s.dump()
        hold.release()
        expect(await end(p)).toBe('damaged')
        expect(await x.s.dump()).toBe(before)
      }
  })
})

// What the head of record-store-idb.ts lists as not found (its numbers here; 1 stands in record-pages.test.ts). A test
// that fails because the case is found now is good news: the list and the test go together.
describe('KNOWN LIMIT: what someone who writes records without the key does unnoticed', () => {
  const record = (s: Stock, at: IDBValidKey) => s.raw((os) => os.get(at))
  const everyRecord = async (s: Stock): Promise<Array<[IDBValidKey, unknown]>> => {
    let recs: unknown[] = []
    const keys = (await s.raw((os) => {
      const all = os.getAll()
      all.onsuccess = () => (recs = all.result)
      return os.getAllKeys()
    })) as IDBValidKey[]
    return keys.map((k, i) => [k, recs[i]])
  }
  const putAll = (s: Stock, records: ReadonlyArray<readonly [IDBValidKey, unknown]>) =>
    s.raw((os) => {
      os.clear()
      for (const [k, r] of records) os.put(r, k)
    })
  const first = async (s: Stock, k: string, v?: string) => {
    const r = await s.connect().get([k], v)
    return r.ok ? r.rows[0]?.value[0] : r.reason
  }

  it('2: a stretch of pages from before a split', async () => {
    const x = await paged()
    const whole = await record(x.s, ['p', x.at[1]!])
    const v = await ok(x.s.connect().commit(x.v, write('h2', { put: [sized(key(20), 5000, 'y')] })))
    const now = (await x.s.pages()).map((p) => p.low)
    expect(now.length).toBe(5)
    await x.s.raw((os) => {
      os.put(whole, ['p', x.at[1]!])
      for (const low of now) if (!x.at.includes(low)) os.delete(['p', low])
    })
    const r = await x.s.connect().scan({ from: '-', limit: 500 }, v)
    expect(r.ok && r.rows.length).toBe(40)
    expect(await first(x.s, key(20), v)).toBe('x')
  })
  it('3: the old head alone, beside newer pages: its token is back, reads and a commit at it succeed', async () => {
    const x = await paged()
    const head = await record(x.s, ['m', 'head'])
    const v2 = await ok(x.s.connect().commit(x.v, write('h2', { put: [sized(key(0), 1024, 'y')] })))
    await x.s.raw((os) => void os.put(head, ['m', 'head']))
    expect(await x.s.connect().readHead()).toEqual({ kind: 'records', version: x.v, head: 'h' })
    expect(await first(x.s, key(0), x.v)).toBe('y')
    expect(await first(x.s, key(0), v2)).toBe('conflict')
    await ok(x.s.connect().commit(x.v, write('h3')))
  })
  it('3: the old head put back under a walk: the walk goes on over the rows it holds from before', async () => {
    const x = await paged(14 * 30)
    const a = x.s.connect()
    await a.scan({ from: 'c/', limit: 100 }, x.v)
    await a.scan({ from: 'c/', after: key(99), limit: 100 }, x.v)
    const head = await record(x.s, ['m', 'head'])
    await ok(x.s.connect().commit(x.v, write('h2', { put: [sized(key(250), 1024, 'y')] })))
    await x.s.raw((os) => void os.put(head, ['m', 'head']))
    const r = await a.scan({ from: 'c/', after: key(199), limit: 100 }, x.v)
    expect(r.ok && r.rows.find((y) => y.key === key(250))?.value[0]).toBe('x')
    expect(await first(x.s, key(250), x.v)).toBe('y')
  })
  it('3: the old record of a move, beside newer pages', async () => {
    const x = await moving()
    const move = await record(x.s, ['m', 'move'])
    await ok(x.s.connect().commit(x.v, { kind: 'stage', progress: 'p2', put: [sized(key(0), 1024, 'y')] }))
    await x.s.raw((os) => void os.put(move, ['m', 'move']))
    expect(await x.s.connect().readHead()).toMatchObject({ kind: 'moving', version: x.v, progress: 'p' })
    expect(await first(x.s, key(0), x.v)).toBe('y')
  })
  it('4: the content of the lock: bytes that do not open, or an old one value, which an old build then takes for the stock', async () => {
    const x = await paged()
    const lock = (await record(x.s, 'state')) as { blob: { iv: Uint8Array; ct: Uint8Array } }
    await x.s.raw((os) => void os.put({ ...lock, blob: { iv: lock.blob.iv, ct: lock.blob.ct.map((b) => b ^ 1) } }, 'state'))
    const v = await ok(x.s.connect().commit(x.v, write('h2')))
    const blob = await x.s.sealer.sealText(x.s.name, '{"codec":1,"old":true}')
    await x.s.raw((os) => void os.put({ version: 'v', blob, lock: true }, 'state'))
    await ok(x.s.connect().commit(v, write('h3')))
    const old = x.s.oldPort()
    expect((await old.read()).state).toEqual({ codec: 1, old: true })
    old.close()
  })
  it('5: the whole database as it was; and the one value of before the move with every other record gone', async () => {
    const x = await moving()
    const oneValue = await record(x.s, 'state')
    const v = await ok(x.s.connect().commit(x.v, { kind: 'activate', head: 'h', lock: LOCK }))
    const then = await everyRecord(x.s)
    await ok(x.s.connect().commit(v, write('h2', { del: [key(0)] })))
    await putAll(x.s, then)
    expect(await x.s.connect().readHead()).toEqual({ kind: 'records', version: v, head: 'h' })
    expect(await first(x.s, key(0), v)).toBe('x')
    await putAll(x.s, [['state', oneValue]])
    expect(await x.s.connect().readHead()).toMatchObject({ kind: 'legacy', state: { codec: 1 } })
  })
  it('6: every record deleted: `empty`, and a create starts a new stock', async () => {
    const x = await paged()
    await putAll(x.s, [])
    expect(await x.s.connect().readHead()).toEqual({ kind: 'empty' })
    await ok(x.s.connect().commit(null, { kind: 'create', head: 'fresh', lock: LOCK }))
    expect(await everything(x.s)).toEqual({ ok: true, rows: [], more: false })
  })
  it('6: but one record left of it is enough: damaged, or the one value in force', async () => {
    const x = await paged()
    for (const [k, r] of await everyRecord(x.s)) {
      await putAll(x.s, [[k, r]])
      expect(await end(x.s.connect().readHead())).toBe('damaged')
      expect(await end(x.s.connect().commit(null, { kind: 'create', head: 'fresh', lock: LOCK }))).toBe('damaged')
    }
  })
  it('7: a prepared move deleted; the version of the old value, and the meta of a discarded move, exchanged', async () => {
    const x = await moving()
    const { version } = (await record(x.s, 'state')) as { version: string }
    await x.s.raw((os) => {
      os.delete(['m', 'move'])
      for (const low of x.at) os.delete(['p', low])
    })
    expect(await x.s.connect().readHead()).toMatchObject({ kind: 'legacy', version: `${version}+o` })
    await ok(x.s.connect().commit(`${version}+o`, { kind: 'stage', progress: 'again' }))
    const y = await moving()
    await ok(y.s.connect().commit(y.v, { kind: 'discard', progress: null, del: rowsOf(40).map((r) => r.key) }))
    const [old, move] = [(await record(y.s, 'state')) as object, (await record(y.s, ['m', 'move'])) as object]
    await y.s.raw((os) => {
      os.put({ ...old, version: 'any' }, 'state')
      os.put({ ...move, meta: 'other' }, ['m', 'move'])
    })
    expect(await y.s.connect().readHead()).toEqual({ kind: 'legacy', version: 'any+other', state: { codec: 1 } })
    await ok(y.s.connect().commit('any+other', { kind: 'stage', progress: 'p' }))
  })
  it('8: records under keys this store does not use', async () => {
    const x = await paged()
    await x.s.raw((os) => {
      os.put('x', 'other')
      os.put({ any: 1 }, ['m', 'none'])
      os.put(null, ['z'])
    })
    expect(await end(x.s.connect().readHead())).toBe('answered')
    await ok(x.s.connect().commit(x.v, write('h2', { del: [key(0)] })))
    expect(await end(everything(x.s))).toBe('answered')
  })
})

describe('a TypeError of a commit is the caller\'s request, nothing else', () => {
  it('one thrown by the sealer or before the transaction is `failed`, nothing written', async () => {
    const x = await paged()
    const before = await x.s.dump()
    const boom = () => {
      throw new TypeError('not the caller')
    }
    const change = write('h2', { put: [{ key: key(1), value: 'new' }] })
    const store = (sealer: object, seams = {}) => idbRecordStore({ idb: x.s.idb, keyRange: IDBKeyRange as never, name: x.s.name, sealer: { ...x.s.sealer, ...sealer } as Sealer, uuid: () => crypto.randomUUID(), clock: realClock, seams })
    expect(await end(store({ sealBytes: boom }).commit(x.v, change))).toBe('failed')
    expect(await end(store({ sealText: boom }).commit(x.v, change))).toBe('failed')
    expect(await end(store({}, { beforeTransaction: boom }).commit(x.v, change))).toBe('failed')
    expect(await x.s.dump()).toBe(before)
  })
  it('a malformed request, a change that does not fit the stock, and an end of a move that leaves rows are TypeErrors', async () => {
    const x = await paged()
    expect(await end(x.s.connect().commit(x.v, { kind: 'write' } as never))).toContain('TypeError')
    expect(await end(x.s.connect().commit(x.v, { kind: 'stage', progress: 'p' }))).toContain('TypeError')
    const y = await moving()
    expect(await end(y.s.connect().commit(y.v, { kind: 'discard', progress: null }))).toContain('TypeError')
  })
})

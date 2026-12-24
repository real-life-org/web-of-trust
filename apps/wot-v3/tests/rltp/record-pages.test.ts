// @vitest-environment node
// The pages of the record store (record-pages.ts, record-store-idb.ts) on fake-indexeddb: what the library's
// contract suite (record-store-idb.test.ts) does not know of. Sizes, split and merge with their hysteresis and
// the bound on the number of pages; a stock in another layout refused; a commit that cuts pages anew aborted at
// every write; pages lost, moved or put back; and random sequences of commits against a plain map.
// More sequences: WOT_PAGES_RUNS=<n>. One seed alone: WOT_PAGES_SEED=<n> vitest run tests/rltp/record-pages.test.ts -t "random sequences"
import { describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { RecordStoreError, type RecordChange, type RecordStore } from '@real-life/trust-protocol'
import { RecordLayoutError, type RecordStoreSeams } from '../../src/adapters/rltp/record-store-idb'
import { changed, changePages, cut, decodePage, encodePage, holdToOpened, inKeyOrder, isLarge, isResting, mayMerge, pack, PAGE_FILL, PAGE_TARGET, ROW_ALONE, ROW_FRAME, rowSize, WINDOW, type Near, type Page, type PageRow, type PageSource, type RowChanges } from '../../src/adapters/rltp/record-pages'
import { checkPages, LOCK, pageBound, stock as stockOn } from './record-store-idb.driver'

// many sealed commits per test: long under a loaded machine
vi.setConfig({ testTimeout: 120_000 })

const stock = (idb: IDBFactory = new IDBFactory()) => stockOn(idb, IDBKeyRange)
type Stock = Awaited<ReturnType<typeof stock>>
type Row = { key: string; value: string }

const write = (head: string, parts: Omit<Extract<RecordChange, { kind: 'write' }>, 'kind' | 'head'> = {}): RecordChange => ({ kind: 'write', head, ...parts })
const ok = async (p: ReturnType<RecordStore['commit']>): Promise<string> => {
  const r = await p
  if (!r.ok) throw new Error(`commit: ${r.reason}`)
  return r.version
}
const everyRow = async (s: RecordStore, limit = 500): Promise<Row[]> => {
  const out: Row[] = []
  let after: string | undefined
  for (;;) {
    const r = await s.scan(after === undefined ? { from: '-', limit } : { from: '-', after, limit })
    if (!r.ok) throw new Error('scan')
    out.push(...r.rows)
    if (!r.more) return out
    after = r.rows[r.rows.length - 1]!.key
  }
}
/** rows as short text, so that a failing comparison stays small */
const short = (rows: readonly Row[]) => rows.map((r) => `${r.key}=${r.value.length}:${r.value.slice(0, 8)}`).join(' ')
const thrown = async (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e)
async function rejects(p: Promise<unknown>, code: string): Promise<RecordStoreError> {
  const e = await thrown(p)
  expect(e instanceof RecordStoreError && e.code, String(e)).toBe(code)
  return e as RecordStoreError
}
const key = (i: number) => `c/${String(i).padStart(4, '0')}`
/** a value so that the row counts `size` in its page */
const sized = (k: string, size: number, c = 'x'): Row => ({ key: k, value: c.repeat(size - k.length - ROW_FRAME) })
/** a small generator with a seed (mulberry32) */
const random = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const lows = async (s: Stock) => (await s.pages()).map((p) => p.low)

describe('sizes', () => {
  const row = (k: string, size: number): PageRow => ({ ...sized(k, size), bytes: size - k.length - ROW_FRAME })
  it('a page of exactly the target stays whole, one byte more is cut; a row of exactly 4 KiB is packed, one byte more stands alone', () => {
    const quarter = PAGE_TARGET / 4
    const four = ['a', 'b', 'c', 'd'].map((k) => row(k, quarter))
    expect(quarter).toBe(ROW_ALONE)
    expect(cut('', null, four).map((p) => p.n)).toEqual([4])
    expect(cut('', null, [...four, row('e', ROW_FRAME + 1)]).map((p) => p.n)).toEqual([3, 2])
    expect(cut('', null, [four[0]!, row('b', ROW_ALONE + 1), four[2]!]).map((p) => [p.low, p.high, p.n])).toEqual([['', 'b', 1], ['b', 'c', 1], ['c', null, 1]])
    // the large row first: it keeps the low of the page
    expect(cut('', 'z', [row('b', ROW_ALONE + 1), four[2]!]).map((p) => [p.low, p.high, p.n])).toEqual([['', 'c', 1], ['c', 'z', 1]])
    expect(cut('', null, []).map((p) => [p.low, p.high, p.n])).toEqual([['', null, 0]])
  })
  it('a page is about as long as its size, also for many empty values', () => {
    const rows = Array.from({ length: 700 }, (_, i): PageRow => ({ key: `k${i}`, value: '', bytes: 0 }))
    for (const p of cut('', null, rows)) expect(encodePage(p.high, p.rows).length).toBeLessThan(PAGE_TARGET + 256)
  })
  it('a page is read back as written: quotes, newlines, characters of several bytes, a leading U+FEFF', () => {
    const values = ['', '{"a":"b\\n"}', '\n\n[1]\n', '\uFEFFx', 'grüße 🌍', 'z']
    const rows = values.map((value, i): PageRow => ({ key: `k${i}`, value, bytes: new TextEncoder().encode(value).length }))
    const at = { low: 'k', high: 'l', n: rows.length, size: rows.reduce((n, r) => n + rowSize(r), 0) }
    expect(decodePage(encodePage('l', rows), at)).toEqual(rows)
  })
  /** a page's bytes from the parts given: an index (as it stands, or its JSON), the length it says it has, the values */
  const bytesOf = (index: unknown, values: string | Uint8Array, says?: number) => {
    const enc = new TextEncoder()
    const i = index instanceof Uint8Array ? index : enc.encode(typeof index === 'string' ? index : JSON.stringify(index))
    const v = typeof values === 'string' ? enc.encode(values) : values
    const out = new Uint8Array(4 + i.length + v.length)
    new DataView(out.buffer).setUint32(0, says ?? i.length)
    out.set(i, 4)
    out.set(v, 4 + i.length)
    return out
  }
  const two: PageRow[] = [{ key: 'b', value: 'one', bytes: 3 }, { key: 'c', value: 'two', bytes: 3 }]
  const at = { low: 'a', high: 'd' as string | null, n: 2, size: two.reduce((n, r) => n + rowSize(r), 0) }
  const good = encodePage('d', two)
  const index = JSON.stringify(['d', 'b', 3, 'c', 3])
  const more = (b: Uint8Array, ...x: number[]) => Uint8Array.from([...b, ...x])
  // each malformation alone, with counts that agree with it wherever they can: so it is this check that finds it
  const malformed: Array<[what: string, page: Uint8Array<ArrayBuffer>, of?: Partial<typeof at>, why?: RegExp]> = [
    ['no byte', new Uint8Array(0), {}, /no page/],
    ['three bytes', good.slice(0, 3), {}, /no page/],
    ['only the length of an index', good.slice(0, 4), {}, /longer than the page/],
    ['an index of no byte', bytesOf('', ''), { n: 0, size: 0 }],
    ['an index longer than the page', bytesOf(index, 'onetwo', 1000), {}, /longer than the page/],
    ['an index longer than any page', bytesOf(index, 'onetwo', 0xffffffff), {}, /longer than the page/],
    ['an index cut one byte short', bytesOf(index, 'onetwo', index.length - 1)],
    ['an index one byte too long', bytesOf(index, 'onetwo', index.length + 1)],
    ['an index that is no JSON', bytesOf('x', '')],
    ['an index that is no UTF-8', bytesOf(Uint8Array.of(0x5b, 0x22, 0xff, 0x22, 0x5d), '')],
    ['an index that is no list', bytesOf('{}', ''), { n: 0, size: 0 }, /no page/],
    ['an index that is null', bytesOf('null', ''), { n: 0, size: 0 }, /no page/],
    ['an empty index', bytesOf([], ''), { n: 0, size: 0 }, /no page/],
    ['a key without a length', bytesOf(['d', 'b', 3, 'c'], 'onetwo'), {}, /no page/],
    ['a key that is a number', bytesOf(['d', 1, 3, 'c', 3], 'onetwo'), {}, /not one/],
    ['a length that is a text', bytesOf(['d', 'b', '3', 'c', 3], 'onetwo'), {}, /not one/],
    ['a length that is null', bytesOf(['d', 'b', null, 'c', 3], 'onetwo'), {}, /not one/],
    ['a length that is no whole number', bytesOf(['d', 'b', 2.5, 'c', 3.5], 'onetwo'), {}, /not one/],
    ['a negative length', bytesOf(['d', 'b', -1, 'c', 7], 'onetwo'), {}, /not one/],
    ['a length past the end', bytesOf(['d', 'b', 3, 'c', 4], 'onetwo'), { size: at.size + 1 }, /past the end/],
    ['a first length past the end', bytesOf(['d', 'b', 1e9, 'c', 3], 'onetwo'), { size: at.size + 1e9 - 3 }, /past the end/],
    ['lengths short of the values: a byte left over', bytesOf(['d', 'b', 3, 'c', 2], 'onetwo'), { size: at.size - 1 }, /more than its rows/],
    ['a byte after the last value', more(good, 0), {}, /more than its rows/],
    ['values of a row the index does not name', bytesOf(['d', 'b', 3], 'onetwo'), { n: 1, size: rowSize(two[0]!) }, /more than its rows/],
    ['the last byte missing', good.slice(0, -1), {}, /past the end/],
    ['a value that is no UTF-8', bytesOf(index, Uint8Array.of(0x6f, 0xff, 0x65, 0x74, 0x77, 0x6f))],
    ['lengths that cut a character in two', bytesOf(['d', 'b', 1, 'c', 1], 'ü'), { size: at.size - 4 }],
    ['the keys in the wrong order', encodePage('d', [...two].reverse()), {}, /range or order/],
    ['a key twice', encodePage('d', [two[0]!, two[0]!]), {}, /range or order/],
    ['a key before the page', good, { low: 'bb' }, /range or order/],
    ['a key at the end of the page', encodePage('c', two), { high: 'c' }, /range or order/],
    ['another end than the next page begins at', good, { high: 'e' }, /it ends at/],
    ['an end where the stock goes on', encodePage(null, two), {}, /it ends at/],
    ['no end where the stock ends', good, { high: null }, /it ends at/],
    ['an end that is no key', bytesOf([4, 'b', 3, 'c', 3], 'onetwo'), {}, /it ends at/],
    ['another number of rows in the record', good, { n: 1 }, /another number or size/],
    ['another size in the record', good, { size: at.size + 1 }, /another number or size/],
  ]
  it.each(malformed)('a page is refused with an Error, never read short: %s', (_what, page, of, why) => {
    expect(decodePage(good, at).map((r) => r.value)).toEqual(['one', 'two'])
    let e: unknown = null
    let rows: unknown = null
    try {
      rows = decodePage(page, { ...at, ...of })
    } catch (x) {
      e = x
    }
    expect(rows).toBe(null)
    expect(e instanceof Error).toBe(true)
    if (why) expect((e as Error).message).toMatch(why)
  })
  it('a page inside a larger buffer is read from its own bytes', () => {
    const buffer = new Uint8Array(good.length + 20).fill(0x5b)
    buffer.set(good, 7)
    expect(decodePage(buffer.subarray(7, 7 + good.length), at)).toEqual(two)
  })
  it('a row that counts another length than its value has is not written', () => {
    for (const bytes of [0, 2, 4]) expect(() => encodePage('d', [{ key: 'b', value: 'one', bytes }])).toThrow('another length')
    expect(() => encodePage('d', [{ key: 'b', value: 'ü', bytes: 1 }])).toThrow('another length')
  })
  it('a commit that only adds rows or lets them grow, without a split, asks for no neighbour', async () => {
    const pages: Page<string>[] = [{ low: '', high: 'm', n: 1, size: rowSize(row('b', 900)), rows: [row('b', 900)], stored: 'p' }]
    const got = await changePages(pages, { set: new Map([['b', row('b', 1000)], ['c', row('c', 500)]]), del: new Set() }, {
      near: () => Promise.reject(new Error('asked for a neighbour')),
    })
    expect(got!.map((p) => [p.low, p.high, p.n, p.stored])).toEqual([['', 'm', 2, null]])
  })
})

describe("a commit's changes on one page (changed)", () => {
  /** the plain form: every change of the commit is looked at for the page, and the rows are sorted at the end */
  const plain = (rows: readonly PageRow[], within: (key: string) => boolean, c: RowChanges) => {
    let any = false
    let lost = false
    const seen = new Set<string>()
    const out: PageRow[] = []
    for (const r of rows) {
      if (c.del.has(r.key)) {
        any = lost = true
        continue
      }
      const next = c.set.get(r.key)
      if (next) {
        seen.add(r.key)
        any = true
        if (next.bytes < r.bytes) lost = true
      }
      out.push(next ?? r)
    }
    for (const [key, r] of c.set)
      if (!seen.has(key) && within(key)) {
        any = true
        out.push(r)
      }
    out.sort((a, b) => (a.key < b.key ? -1 : 1))
    return { rows: out, any, lost }
  }

  it('agrees with the plain form over generated commits: the same rows in the same order, any and lost', () => {
    // keys whose order differs between code units, code points and a locale; and one that begins another
    const pool = ['', 'a', 'B', 'b', 'ä', 'z', '~', '\uE000', '\u{1F30D}'].flatMap((x) => ['0', '1', '1/', '10', '2', '9'].map((y) => x + y)).sort()
    const reached = { outside: 0, atLow: 0, atHigh: 0, noEnd: 0, emptyPage: 0, added: 0, replaced: 0, smaller: 0, sameSize: 0, deleted: 0, deletedAbsent: 0, setAndDeleted: 0, nothing: 0, onlyGrown: 0 }
    for (let seed = 1; seed <= 4000; seed++) {
      const rnd = random(seed)
      const int = (n: number) => Math.floor(rnd() * n)
      const low = rnd() < 0.2 ? '' : pool[int(pool.length)]!
      const after = pool.filter((k) => k > low)
      const high = rnd() < 0.2 || after.length === 0 ? null : after[int(after.length)]!
      const within = (k: string) => k >= low && (high === null || k < high)
      const row = (k: string): PageRow => {
        const bytes = int(4)
        return { key: k, value: 'x'.repeat(bytes), bytes }
      }
      const full = rnd()
      const rows = pool.filter((k) => within(k) && rnd() < full).map(row)
      const standing = new Map(rows.map((r) => [r.key, r]))
      const many = rnd() * rnd()
      const picked = pool.filter((k) => rnd() < ((k === low || k === high) && rnd() < 0.5 ? 1 : many))
      const set: PageRow[] = []
      const del: string[] = []
      for (const k of picked) {
        const way = rnd()
        if (way < 0.7) set.push(row(k))
        if (way > 0.6) del.push(k)
      }
      for (const list of [set, del] as unknown[][])
        for (let i = list.length - 1; i > 0; i--) {
          const j = int(i + 1)
          ;[list[i], list[j]] = [list[j], list[i]]
        }
      const c: RowChanges = { set: new Map(set.map((r) => [r.key, r])), del: new Set(del) }
      const want = plain(rows, within, c)
      const got = changed({ low, high, rows }, inKeyOrder(c))
      const say = (x: typeof want) => `any=${x.any} lost=${x.lost} ${x.rows.map((r) => `${r.key}:${r.bytes}`).join(' ')}`
      expect(say(got), `seed ${seed}`).toBe(say(want))
      // the very rows: a page that stands is told by them
      expect(got.rows.every((r, i) => r === want.rows[i]), `seed ${seed}: the same rows`).toBe(true)

      if (high === null) reached.noEnd++
      if (rows.length === 0) reached.emptyPage++
      if (!want.any) reached.nothing++
      if (want.any && !want.lost) reached.onlyGrown++
      for (const r of set) {
        const old = standing.get(r.key)
        if (!within(r.key)) reached.outside++
        else if (!old) reached.added++
        else {
          reached.replaced++
          if (r.bytes < old.bytes) reached.smaller++
          if (r.bytes === old.bytes) reached.sameSize++
        }
        if (r.key === low) reached.atLow++
        if (r.key === high) reached.atHigh++
        if (old && c.del.has(r.key)) reached.setAndDeleted++
      }
      for (const k of del) reached[standing.has(k) ? 'deleted' : 'deletedAbsent']++
    }
    for (const [what, n] of Object.entries(reached)) expect(n, `${what}: ${JSON.stringify(reached)}`).toBeGreaterThan(50)
  })

  it('twice the pages with twice the changes cost about twice the comparisons, not four times', async () => {
    /** a key that counts how often it is compared */
    let compared = 0
    class Counted extends String {
      [Symbol.toPrimitive]() {
        compared++
        return this.toString()
      }
    }
    const PER_PAGE = 5
    const cost = async (n: number): Promise<number> => {
      const name = (i: number) => String(i).padStart(5, '0')
      const small = (k: string): PageRow => ({ key: k, value: 'x', bytes: 1 })
      const pages = Array.from({ length: n }, (_, i): Page<string> => {
        const rows = [small(`${name(i)}/`)]
        return { low: i === 0 ? '' : name(i), high: i + 1 < n ? name(i + 1) : null, n: 1, size: rowSize(rows[0]!), rows, stored: name(i) }
      })
      const added = pages.flatMap((_, i) => Array.from({ length: PER_PAGE }, (_, j) => small(new Counted(`${name(i)}/${j}`) as unknown as string)))
      compared = 0
      const after = await changePages(pages, { set: new Map(added.map((r) => [r.key, r])), del: new Set() }, { near: () => Promise.reject(new Error('asked for a neighbour')) })
      expect(after!.map((p) => p.n).filter((rows) => rows !== 1 + PER_PAGE)).toEqual([])
      return compared
    }
    const [one, two] = [await cost(200), await cost(400)]
    expect(one).toBeGreaterThan(0)
    expect(two / one, `${one} comparisons for 200 pages, ${two} for 400`).toBeLessThan(3)
  })
})

describe('the planning goes on from the last step (changePages)', () => {
  type Work = Page<string> & { readonly lost: boolean }
  const sizeOf = (rows: readonly PageRow[]): number => rows.reduce((n, r) => n + rowSize(r), 0)
  function pagesOver<S>(low: string, high: string | null, parts: readonly (readonly PageRow[])[]): Page<S>[] {
    const lowOf = (i: number): string => (i === 0 ? low : (parts[i]![0] as PageRow).key)
    return parts.map((rows, i) => ({ low: lowOf(i), high: i + 1 < parts.length ? lowOf(i + 1) : high, n: rows.length, size: sizeOf(rows), rows, stored: null }))
  }
  /** the plain form: after every step the whole strip is looked at again from its first page. `did`: what it came to */
  const plain = async (touched: readonly Page<string>[], changes: RowChanges, source: PageSource<string>, did: (what: string) => void): Promise<Work[] | null> => {
    const sorted = inKeyOrder(changes)
    let strip: Work[] = touched.flatMap((p) => {
      const { rows, any, lost } = changed(p, sorted)
      // a deletion of keys without a row: the page stands as it is
      if (!any) return [{ ...p, lost: false }]
      const parts = cut<string>(p.low, p.high, rows)
      // kept whole and nothing lost: the window rule holds as before, unless the page rests or rested alone
      const dirty = lost || parts.length > 1 || isResting(p) || isResting(parts[0]!)
      return parts.map((x) => ({ ...x, lost: dirty }))
    })
    const joined = (i: number): boolean => i >= 0 && i + 1 < strip.length && strip[i]!.high === strip[i + 1]!.low

    /** neighbours still unknown that a window with a lost page could take in */
    const missing = (): Near[] => {
      const asks = new Map<string, Near>()
      strip.forEach((p, at) => {
        if (!p.lost || isLarge(p)) return
        for (const step of [-1, 1] as const) {
          let i = at
          for (let left = WINDOW - 1; left > 0; left--) {
            const edge = strip[i]!
            if (step < 0 ? edge.low === '' : edge.high === null) break
            if (!joined(step < 0 ? i - 1 : i)) {
              const id = step < 0 ? `<${edge.low}` : `>${edge.high}`
              if ((asks.get(id)?.count ?? 0) < left) asks.set(id, step < 0 ? { before: edge.low, count: left } : { from: edge.high as string, count: left })
              break
            }
            i += step
            // a large page ends every window; an empty page still needs its direct neighbour, which is this one
            if (isLarge(strip[i]!)) break
          }
        }
      })
      return [...asks.values()]
    }
    const replace = (at: number, len: number, by: Page<string>[]) => {
      const old = strip.slice(at, at + len)
      // a part that is a stored page as it stands is not written again
      const kept = by.map((p) => {
        const same = old.find((o) => o.stored !== null && o.low === p.low && o.high === p.high && o.n === p.n && o.rows.every((r, i) => r === p.rows[i]))
        return { ...(same ?? p), lost: true }
      })
      strip.splice(at, len, ...kept)
    }

    /** an empty page goes into the smaller of its neighbours (the cheaper one to write); true when one did */
    const absorbEmpty = (): boolean => {
      const at = strip.findIndex((p) => p.n === 0 && !(p.low === '' && p.high === null))
      if (at < 0) return false
      did('empty page')
      const sides = [at - 1, at + 1].filter((i) => joined(Math.min(i, at)))
      const into = sides.sort((a, b) => strip[a]!.size - strip[b]!.size)[0]!
      const first = Math.min(at, into)
      replace(first, 2, pagesOver(strip[first]!.low, strip[first + 1]!.high, [strip[into]!.rows]))
      return true
    }
    /** one window that packs into fewer pages is packed; true when one was */
    const mergeOne = (): boolean => {
      for (let len = WINDOW; len >= 2; len--)
        for (let at = 0; at + len <= strip.length; at++) {
          const w = strip.slice(at, at + len)
          if (!w.some((p) => p.lost)) continue
          if (!w.every((_, i) => i === len - 1 || joined(at + i))) {
            did('a window with a gap')
            continue
          }
          if (!mayMerge(w)) {
            did('may not merge')
            continue
          }
          const parts = pack(w.flatMap((p) => p.rows), PAGE_FILL)
          if (parts.length >= len) {
            did('packs into no fewer')
            continue
          }
          did(`merge of ${len}`)
          replace(at, len, pagesOver(w[0]!.low, w[len - 1]!.high, parts))
          return true
        }
      return false
    }

    for (;;) {
      const asks = missing()
      if (asks.length > 0) {
        const got = await source.near(asks)
        if (got === null) return null
        const covered = (low: string) => strip.some((p) => p.low <= low && (p.high === null || low < p.high))
        const fresh = new Map(got.filter((p) => !covered(p.low)).map((p) => [p.low, { ...p, lost: false }]))
        if (fresh.size === 0) throw new Error('record pages: a neighbour asked for did not come')
        strip = [...strip, ...fresh.values()].sort((a, b) => (a.low < b.low ? -1 : 1))
        continue
      }
      if (absorbEmpty() || mergeOne()) continue
      if (strip.length === 1 && strip[0]!.low === '' && strip[0]!.high === null) did(strip[0]!.n === 0 ? 'the whole range, empty' : 'the whole range')
      return strip
    }
  }

  it('agrees with the plain form over generated stocks and commits: the same pages in the same order, the same marks, the same questions to the source', { timeout: 600_000 }, async () => {
    const reached: Record<string, number> = Object.fromEntries(
      ['merge of 4', 'merge of 3', 'merge of 2', 'empty page', 'may not merge', 'packs into no fewer', 'a window with a gap', 'the whole range', 'the whole range, empty', 'asked', 'asked again', 'moved'].map((k) => [k, 0]),
    )
    const K = 1024
    for (let seed = 1; seed <= Number(process.env.WOT_PAGES_RUNS ?? 60) * 20; seed++) {
      const rnd = random(seed)
      const int = (n: number) => Math.floor(rnd() * n)
      const pick = <T,>(xs: readonly T[]): T => xs[int(xs.length)]!
      // only the length counts here: nothing is written
      const row = (k: string, size: number): PageRow => ({ key: k, value: '', bytes: size - k.length - ROW_FRAME })
      const sizes = pick([[60, 200, 900], [900, 1500, 2500], [3 * K + 1, 3500, 4 * K, 200], [60, 900, 5 * K, 3 * K + 1], [4 * K, 4 * K + 1, 16 * K]])
      // a stock as packed: every page cut where the sizes ask for it, or left loose
      const all: PageRow[] = Array.from({ length: pick([3, 30, 200, 500]) }, (_, i) => row(`k${String(i * 2).padStart(5, '0')}`, pick(sizes)))
      const parts: PageRow[][] = []
      for (const r of all) {
        const last = parts.at(-1)
        const full = last === undefined || rowSize(r) > ROW_ALONE || rowSize(last[0]!) > ROW_ALONE || last.reduce((n, x) => n + rowSize(x), 0) + rowSize(r) > PAGE_FILL
        if (full || rnd() < 0.03) parts.push([r])
        else last.push(r)
      }
      const stockPages = parts.map((rows, i): Page<string> => {
        const low = i === 0 ? '' : rows[0]!.key
        return { low, high: parts[i + 1]?.[0]!.key ?? null, n: rows.length, size: rows.reduce((n, r) => n + rowSize(r), 0), rows, stored: low }
      })
      // deletes across most pages, or in a few; whole pages, all rows but some, or some rows; a few rows set
      const share = pick([0.1, 0.5, 0.85, 1])
      const gone = pick([0.2, 0.7, 0.9, 0.97, 1])
      const [set, del] = [new Map<string, PageRow>(), new Set<string>()]
      const touched = stockPages.filter((p) => {
        if (rnd() >= share) return false
        const whole = rnd() < 0.15
        for (const r of p.rows) if (whole || rnd() < gone) del.add(r.key)
        if (rnd() < 0.15) {
          const r = pick(p.rows)
          const k = rnd() < 0.5 ? r.key : `${r.key}+`
          del.delete(k)
          set.set(k, row(k, pick(sizes)))
        }
        // a key without a row: the page is looked at and stands
        if (rnd() < 0.1) del.add(`${p.rows[0]!.key}-`)
        return true
      })
      if (touched.length === 0) continue
      const order = pick(['all', 'all', 'one at a time', 'the first question only', 'moves'] as const)
      const movesAt = 1 + int(3)
      const run = async (plan: (source: PageSource<string>) => Promise<Page<string>[] | null>) => {
        const asked: string[] = []
        const got = await plan({
          near: async (asks) => {
            asked.push(JSON.stringify(asks))
            if (order === 'moves' && asked.length === movesAt) return null
            return (order === 'the first question only' ? asks.slice(0, 1) : asks).flatMap((a) => {
              const count = order === 'one at a time' ? 1 : a.count
              if ('from' in a) {
                const i = stockPages.findIndex((p) => p.low === a.from)
                return stockPages.slice(i, i + count)
              }
              const i = stockPages.findIndex((p) => p.low === a.before)
              return stockPages.slice(Math.max(0, i - count), i)
            })
          },
        })
        return { got: got as Work[] | null, asked }
      }
      const changes: RowChanges = { set, del }
      const want = await run((source) => plain(touched, changes, source, (what) => (reached[what]!)++))
      const is = await run((source) => changePages(touched, changes, source))
      const say = (pages: readonly Work[] | null) => pages?.map((p) => `[${p.low},${p.high}) n=${p.n} size=${p.size} stored=${p.stored} lost=${p.lost}`) ?? ['moved']
      const [a, b] = [say(is.got), say(want.got)]
      const differs = a.findIndex((x, i) => x !== b[i])
      expect(differs < 0 ? 'the same' : `page ${differs}: ${a[differs]}, not ${b[differs]}`, `seed ${seed}`).toBe('the same')
      expect(a.length, `seed ${seed}: number of pages`).toBe(b.length)
      expect((is.got ?? []).every((p, i) => p.rows.length === want.got![i]!.rows.length && p.rows.every((r, j) => r === want.got![i]!.rows[j])), `seed ${seed}: the same rows`).toBe(true)
      expect(is.asked.length === want.asked.length && is.asked.every((x, i) => x === want.asked[i]), `seed ${seed}: the same questions`).toBe(true)
      if (want.asked.length > 0) reached.asked!++
      if (want.asked.length > 1) reached['asked again']!++
      if (want.got === null) reached.moved!++
    }
    for (const [what, n] of Object.entries(reached)) expect(n, `${what}: ${JSON.stringify(reached)}`).toBeGreaterThan(20)
  })

  it.each(['merges', 'empty pages'] as const)('twice the pages with twice the %s look at about twice the pages, not four times', async (what) => {
    /** the size of a page, counting how often the planning weighs it */
    let weighed = 0
    class Counted extends Number {
      override valueOf() {
        weighed++
        return super.valueOf()
      }
    }
    // `n` times: two pages that lose most of their rows, or one of them all, and go into one, and a large page that stands. The plain form
    // weighs every large page again after every merge.
    const cost = async (n: number): Promise<number> => {
      const row = (k: string, bytes: number): PageRow => ({ key: k, value: '', bytes })
      const del = new Set<string>()
      const rows: PageRow[][] = []
      for (let i = 0; i < n; i++) {
        const k = String(i).padStart(5, '0')
        for (const half of ['a', 'b']) {
          rows.push(Array.from({ length: 10 }, (_, j) => row(`${k}${half}${j}`, 1000)))
          for (let j = what === 'empty pages' && half === 'b' ? 0 : 1; j < 10; j++) del.add(`${k}${half}${j}`)
        }
        rows.push([row(`${k}c`, ROW_ALONE + 1)])
      }
      const pages = rows.map((of, i): Page<string> => {
        const low = i === 0 ? '' : of[0]!.key
        const size = of.reduce((sum, r) => sum + rowSize(r), 0)
        return { low, high: rows[i + 1]?.[0]!.key ?? null, n: of.length, size: of.length === 1 ? (new Counted(size) as unknown as number) : size, rows: of, stored: low }
      })
      weighed = 0
      const after = await changePages(pages, { set: new Map(), del }, { near: () => Promise.reject(new Error('asked for a neighbour')) })
      expect(after!.length).toBe(2 * n)
      return weighed
    }
    const [one, two] = [await cost(100), await cost(200)]
    expect(one).toBeGreaterThan(0)
    expect(two / one, `${one} pages weighed for 100 ${what}, ${two} for 200`).toBeLessThan(3)
  })
})

describe('what a commit writes is held to what it opened (holdToOpened), whatever planned it', () => {
  const p = (low: string) => ({ low })
  const [a, b, c] = [p(''), p('b'), p('c')]
  const openedAll = () => true
  // pages '' and b replaced up to c, by three; c is deleted into them in the second
  const good = { replaced: [{ pages: [a, b], end: 'c' }], put: ['', 'aa', 'b'], del: [] }
  it('a plan over opened pages holds; so does the first page of a stock without one', () => {
    expect(() => holdToOpened(good, openedAll, false)).not.toThrow()
    expect(() => holdToOpened({ replaced: [{ pages: [a, b, c], end: null }], put: ['', 'zz'], del: ['b', 'c'] }, openedAll, false)).not.toThrow()
    expect(() => holdToOpened({ replaced: [], put: ['', 'b'], del: [] }, openedAll, true)).not.toThrow()
  })
  it.each([
    ['a page replaced that was not opened', good, (x: object) => x !== b, "'b' would be replaced unopened"],
    ['a page deleted that is not among the replaced', { ...good, del: ['c'] }, openedAll, "'c' would be deleted unopened"],
    ['a page written over the one after the stretch', { ...good, put: ['', 'c'] }, openedAll, "written at 'c'"],
    ['a page written before the stretch', { replaced: [{ pages: [b], end: 'c' }], put: ['', 'b'], del: [] }, openedAll, "written at ''"],
    ['a page written with none replaced, on a stock that has pages', { replaced: [], put: [''], del: [] }, openedAll, "written at ''"],
  ])('%s: refused', (_what, plan, opened, why) => {
    expect(() => holdToOpened(plan, opened, false)).toThrow(why)
  })
})

describe('split and merge', () => {
  it('stress: 1,600 rows of 1,000 characters, 14 rounds of a part grown to 5,000 and shrunk back, end near the least number of pages', { timeout: 120_000 }, async () => {
    const s = await stock()
    const a = s.connect()
    const value = (i: number, n: number) => String(i % 10).repeat(n)
    let v = await ok(a.commit(null, { kind: 'create', head: 'h', lock: LOCK, put: Array.from({ length: 1600 }, (_, i) => ({ key: key(i), value: value(i, 1000) })) }))
    const before = await s.pages()
    const least = pack(before.flatMap((p) => p.rows), PAGE_TARGET).length
    expect(least).toBe(100)
    const counts = [before.length]
    for (let round = 0; round < 14; round++) {
      const some = Array.from({ length: 1600 }, (_, i) => i).filter((i) => i % 14 === round)
      v = await ok(a.commit(v, write('h', { put: some.map((i) => ({ key: key(i), value: value(i, 5000) })) })))
      v = await ok(a.commit(v, write('h', { put: some.map((i) => ({ key: key(i), value: value(i, 1000) })) })))
      counts.push((await s.pages()).length)
    }
    const after = await s.pages()
    checkPages(after)
    // the bound for this content is 165 (record-pages.ts); the run ends where it began
    expect(Math.floor(pageBound(after.flatMap((p) => p.rows)))).toBe(165)
    expect(Math.max(...counts), counts.join(' ')).toBeLessThanOrEqual(120)
    expect((await everyRow(a)).every((r, i) => r.key === key(i) && r.value === value(i, 1000))).toBe(true)
  })

  it('a row alternating around the target of its page, and one around 4 KiB, do not split and merge back and forth', async () => {
    const s = await stock()
    const a = s.connect()
    const full = Array.from({ length: 16 }, (_, i) => sized(key(i), 1024))
    let v = await ok(a.commit(null, { kind: 'create', head: 'h', lock: LOCK, put: full.slice(0, 13) }))
    v = await ok(a.commit(v, write('h', { put: full })))
    expect((await lows(s)).length).toBe(1)
    const cuts = async (one: RecordChange, other: RecordChange): Promise<number> => {
      let n = 0
      let last = (await lows(s)).join()
      for (let i = 0; i < 20; i++) {
        v = await ok(a.commit(v, i % 2 === 0 ? one : other))
        const now = (await lows(s)).join()
        if (now !== last) n++
        last = now
      }
      return n
    }
    expect(await cuts(write('h', { put: [{ key: 'd/extra', value: 'x'.repeat(100) }] }), write('h', { del: ['d/extra'] }))).toBe(1)
    expect(await cuts(write('h', { put: [sized(key(5), 1424)] }), write('h', { put: [sized(key(5), 1024)] }))).toBe(0)
    expect(await cuts(write('h', { put: [sized(key(5), ROW_ALONE + 1)] }), write('h', { put: [sized(key(5), ROW_ALONE)] }))).toBeLessThanOrEqual(2)
    checkPages(await s.pages())
    // small enough at last: it goes back among the others
    const alone = (await s.pages()).length
    v = await ok(a.commit(v, write('h', { put: [sized(key(5), 1024)] })))
    expect((await s.pages()).length).toBeLessThan(alone)
  })

  it('a merge leaves room: 2 KiB have to come back before a page splits again', async () => {
    const s = await stock()
    const a = s.connect()
    const v = await ok(a.commit(null, { kind: 'create', head: 'h', lock: LOCK, put: Array.from({ length: 40 }, (_, i) => sized(key(i), 1024)) }))
    await ok(a.commit(v, write('h', { del: Array.from({ length: 12 }, (_, i) => key(i * 3)) })))
    const pages = await s.pages()
    checkPages(pages)
    expect(pages.length).toBe(2)
    for (const p of pages) expect(p.size).toBeLessThanOrEqual(PAGE_FILL)
  })

  it('every row deleted: one empty page; the stock takes rows again', async () => {
    const s = await stock()
    const a = s.connect()
    const rows = Array.from({ length: 60 }, (_, i) => sized(key(i), i % 7 === 0 ? 6000 : 1000))
    const v = await ok(a.commit(null, { kind: 'create', head: 'h', lock: LOCK, put: rows }))
    const empty = await ok(a.commit(v, write('h', { del: rows.map((r) => r.key) })))
    expect((await s.pages()).map((p) => [p.low, p.high, p.n])).toEqual([['', null, 0]])
    expect(await everyRow(a)).toEqual([])
    await ok(a.commit(empty, write('h', { add: [{ key: 'b', value: '1' }] })))
    expect(short(await everyRow(s.connect()))).toBe('b=1:1')
  })
})

describe('a stock in another layout', () => {
  const refusedEverywhere = async (s: Stock, token: string, named: string) => {
    const before = await s.dump()
    const b = s.connect()
    const calls: Array<() => Promise<unknown>> = [
      () => b.readHead(),
      () => b.get(['s/1']),
      () => b.get(['s/1'], token),
      () => b.scan({ from: '-', limit: 10 }),
      () => b.commit(token, write('h2', { put: [{ key: 's/1', value: 'x' }] })),
      () => b.commit('another', write('h2')),
      () => b.commit(null, { kind: 'create', head: 'h2', lock: LOCK }),
      () => b.commit(token, { kind: 'stage', progress: 'p' }),
    ]
    for (const call of calls) {
      const e = await rejects(call(), 'damaged')
      expect(e instanceof RecordLayoutError && e.layout).toBe(named)
      expect(e.message).toContain('Nothing was changed')
    }
    expect(await s.dump()).toBe(before)
  }

  it('the layout before pages, one record per row, is refused: with its rows, without a row, and with its rows beside a head of pages', async () => {
    const s = await stock()
    // as that layout wrote it: a head without a layout, one sealed record per row
    const sealed = (what: string, id: string, text: string) => s.sealer.sealText(`record-store/1\u0000${s.name}\u0000${what}\u0000${id}`, `v${text}`)
    const head = { version: 't1', blob: await sealed('head', 't1', 'h') }
    const rowRec = { blob: await sealed('row', 's/1', 'one'), bytes: 3 }
    const lock = { version: 'l', blob: await s.sealer.sealText(s.name, LOCK), lock: true }
    await s.raw((os) => {
      os.put(head, ['m', 'head'])
      os.put(lock, 'state')
      os.put(rowRec, ['r', 's/1'])
    })
    await refusedEverywhere(s, 't1', 'one record per row')
    await s.raw((os) => void os.delete(['r', 's/1']))
    await refusedEverywhere(s, 't1', 'no layout named')
    const t = await stock()
    const v = await ok(t.connect().commit(null, { kind: 'create', head: 'h', lock: LOCK }))
    await t.raw((os) => void os.put(rowRec, ['r', 's/1']))
    await refusedEverywhere(t, v, 'one record per row')
  })

  it('a later version of the pages, and a head of pages without a layout, are refused; a prepared move too', async () => {
    for (const layout of ['record-pages/2', 'record-pages/1.1', 'something else', undefined]) {
      const s = await stock()
      const v = await ok(s.connect().commit(null, { kind: 'create', head: 'h', lock: LOCK, put: [{ key: 's/1', value: 'one' }] }))
      const head = (await s.raw((os) => os.get(['m', 'head']))) as object
      await s.raw((os) => void os.put({ ...head, layout }, ['m', 'head']))
      await refusedEverywhere(s, v, layout ?? 'no layout named')
    }
    const m = await stock()
    const o = await m.oldPort().commit(null, { codec: 1 } as never)
    if (!o.ok) throw new Error('old port')
    const h = await m.connect().readHead()
    const v = await ok(m.connect().commit((h as { version: string }).version, { kind: 'stage', progress: 'p', put: [{ key: 's/1', value: 'one' }] }))
    const move = (await m.raw((os) => os.get(['m', 'move']))) as object
    await m.raw((os) => void os.put({ ...move, layout: 'record-pages/2' }, ['m', 'move']))
    await refusedEverywhere(m, v, 'record-pages/2')
  })

  it('a head of another layout whose name was changed to this one does not open: damaged', async () => {
    const s = await stock()
    await ok(s.connect().commit(null, { kind: 'create', head: 'h', lock: LOCK }))
    const blob = await s.sealer.sealText(`record-pages/2\u0000${s.name}\u0000head\u0000t`, 'vh')
    await s.raw((os) => void os.put({ layout: s.layout, version: 't', blob }, ['m', 'head']))
    const e = await rejects(s.connect().readHead(), 'damaged')
    expect(e instanceof RecordLayoutError).toBe(false)
  })
})

describe('pages lost, moved or put back', () => {
  const three = async () => {
    const s = await stock()
    const a = s.connect()
    const v = await ok(a.commit(null, { kind: 'create', head: 'h', lock: LOCK, put: Array.from({ length: 40 }, (_, i) => sized(key(i), 1024)) }))
    const p = await s.pages()
    expect(p.map((x) => x.n)).toEqual([14, 14, 12])
    const rec = (low: string) => s.raw((os) => os.get(['p', low]))
    return { s, a, v, at: p.map((x) => x.low) as [string, string, string], rec }
  }
  /** a scan over everything, and a commit on a row of the page at `low`, are refused; nothing is written */
  const found = async (s: Stock, v: string, low: string) => {
    const before = await s.dump()
    await rejects(everyRow(s.connect()), 'damaged')
    await rejects(s.connect().get([low === '' ? key(0) : low]), 'damaged')
    await rejects(s.connect().commit(v, write('h2', { put: [{ key: low === '' ? key(0) : low, value: 'new' }] })), 'damaged')
    expect(await s.dump()).toBe(before)
  }

  it('two pages swapped, a page over its neighbour, a page of another database: damaged', async () => {
    const x = await three()
    const [one, two] = [await x.rec(x.at[0]), await x.rec(x.at[1])]
    await x.s.raw((os) => {
      os.put(two, ['p', x.at[0]])
      os.put(one, ['p', x.at[1]])
    })
    await found(x.s, x.v, x.at[0])
    await found(x.s, x.v, x.at[1])
    const y = await three()
    await y.s.raw((os) => void os.put(one, ['p', '']))
    await found(y.s, y.v, '')
  })

  it('the identity of a page is in its seal: a page put at the place of the one before it, which is gone, keeps range and order and still does not open', async () => {
    const x = await three()
    const last = await x.rec(x.at[2])
    await x.s.raw((os) => {
      os.put(last, ['p', x.at[1]])
      os.delete(['p', x.at[2]])
    })
    // its rows lie in the range it is found at, and it ends where the stock ends: only the seal tells
    const e = await rejects(everyRow(x.s.connect()), 'damaged')
    expect(e.message).toContain('does not open')
    await found(x.s, x.v, x.at[1])
  })

  it('a page missing at the start, in the middle or at the end, or all of them: damaged, its rows never read as absent', async () => {
    for (const gone of [0, 1, 2]) {
      const x = await three()
      await x.s.raw((os) => void os.delete(['p', x.at[gone]!]))
      await rejects(everyRow(x.s.connect()), 'damaged')
      const before = await x.s.dump()
      await rejects(x.s.connect().get([key([0, 14, 28][gone]!)]), 'damaged')
      await rejects(x.s.connect().commit(x.v, write('h2', { put: [{ key: key([0, 14, 28][gone]!), value: 'new' }] })), 'damaged')
      expect(await x.s.dump()).toBe(before)
    }
    const x = await three()
    await x.s.raw((os) => void os.delete(IDBKeyRange.bound(['p'], ['p', []]) as never))
    await rejects(x.s.connect().readHead(), 'damaged')
    await rejects(x.s.connect().commit(x.v, write('h2', { put: [{ key: 'a', value: 'new' }] })), 'damaged')
  })

  it('a page from before a merge put back, one from before a split put back: damaged in a scan', async () => {
    const x = await three()
    const old = await x.rec(x.at[2])
    await ok(x.a.commit(x.v, write('h', { del: Array.from({ length: 12 }, (_, i) => key(28 + i)) })))
    expect(await lows(x.s)).toEqual(x.at.slice(0, 2))
    await x.s.raw((os) => void os.put(old, ['p', x.at[2]]))
    await rejects(everyRow(x.s.connect()), 'damaged')
    const y = await three()
    const whole = await y.rec(y.at[1])
    await ok(y.a.commit(y.v, write('h', { put: [sized(key(20), 5000)] })))
    expect((await lows(y.s)).length).toBe(5)
    await y.s.raw((os) => void os.put(whole, ['p', y.at[1]]))
    await rejects(everyRow(y.s.connect()), 'damaged')
  })

  it('clear counts that differ from the page: damaged', async () => {
    for (const change of [{ n: 13 }, { size: 1 }]) {
      const x = await three()
      const rec = (await x.rec(x.at[1])) as object
      await x.s.raw((os) => void os.put({ ...rec, ...change }, ['p', x.at[1]]))
      await found(x.s, x.v, x.at[1])
    }
  })

  it('bytes that are no page, sealed as one at its place: damaged in every call, nothing is written', async () => {
    const value = new TextEncoder().encode('one')
    const page = (index: string, says = index.length, tail: Uint8Array = value) => {
      const out = new Uint8Array(4 + index.length + tail.length)
      new DataView(out.buffer).setUint32(0, says)
      out.set(new TextEncoder().encode(index), 4)
      out.set(tail, 4 + index.length)
      return out
    }
    const index = '[null,"c/0000",3]'
    const size = 6 + 3 + ROW_FRAME
    const s = await stock()
    const v = await ok(s.connect().commit(null, { kind: 'create', head: 'h', lock: LOCK, put: [{ key: key(0), value: 'one' }] }))
    const put = async (bytes: Uint8Array<ArrayBuffer>, n = 1, of = size) => {
      const blob = await s.sealer.sealBytes(`${s.layout}\u0000${s.name}\u0000page\u0000`, bytes)
      await s.raw((os) => void os.put({ blob, n, size: of }, ['p', '']))
    }
    await put(page(index))
    expect(short(await everyRow(s.connect()))).toBe('c/0000=3:one')
    const bad: Array<[Uint8Array<ArrayBuffer>, number?]> = [
      [new Uint8Array(0)],
      [page(index, 0xffffffff)],
      [page(index, 3)],
      [page('[null,"c/0000",4]'), size + 1],
      [page('[null,"c/0000",2]'), size - 1],
      [page('[null,"c/0000",3')],
      [page(index, undefined, new TextEncoder().encode('one!'))],
      [new TextEncoder().encode('v[null,"c/0000","one",3]')],
    ]
    for (const [bytes, of] of bad) {
      await put(bytes, 1, of)
      await found(s, v, '')
    }
  })

  it('KNOWN LIMIT: an older sealing of a page with the same range is not told from the current one', async () => {
    const x = await three()
    const old = await x.rec(x.at[1])
    await ok(x.a.commit(x.v, write('h', { put: [sized(key(15), 1024, 'y')] })))
    await x.s.raw((os) => void os.put(old, ['p', x.at[1]]))
    const r = await x.s.connect().get([key(15)])
    expect(r.ok && r.rows[0]!.value[0]).toBe('x')
  })

  it('a page replaced between a commit\'s reading and its transaction, under the same token: damaged, nothing written over it', async () => {
    const x = await three()
    const hold = x.s.driver.hold!('commit')
    const p = x.a.commit(x.v, write('h2', { put: [{ key: key(15), value: 'new' }] }))
    await hold.reached
    await x.s.raw((os) => void os.delete(['p', x.at[1]]))
    const before = await x.s.dump()
    hold.release()
    await rejects(p, 'damaged')
    expect(await x.s.dump()).toBe(before)
  })
})

describe('a commit that splits, merges, deletes a page and appends', () => {
  /** pages of 14 rows: the first is split by a large row, the second and third lose rows and merge, rows are
   *  appended to the last */
  const prepared = async (seams?: RecordStoreSeams) => {
    const s = await stock()
    const v = await ok(s.connect().commit(null, { kind: 'create', head: 'h0', lock: LOCK, put: Array.from({ length: 80 }, (_, i) => sized(key(i), 1024)) }))
    const change = write('h1', {
      put: [sized(key(3), 5000)],
      add: [{ key: 'l/000001', value: 'entry' }, { key: 'l/000002', value: 'attempt' }],
      del: Array.from({ length: 18 }, (_, i) => key(30 + i)),
    })
    return { s, v, a: s.connect(seams), change, rows: short(await everyRow(s.connect())) }
  }
  const writesOf = async (): Promise<number> => {
    let n = 0
    const { s, v, a, change } = await prepared({ atWrite: (at) => void (n = at.writes) })
    const before = await lows(s)
    await ok(a.commit(v, change))
    const after = await lows(s)
    checkPages(await s.pages())
    // the commit does what this block is about: pages come (split) and pages go (merge)
    expect(after.filter((l) => !before.includes(l)).length).toBeGreaterThan(0)
    expect(before.filter((l) => !after.includes(l)).length).toBeGreaterThan(0)
    return n
  }
  const unchanged = async (s: Stock, v: string, rows: string, before: string) => {
    expect(await s.dump()).toBe(before)
    const c = s.connect()
    expect(await c.readHead()).toEqual({ kind: 'records', version: v, head: 'h0' })
    expect(short(await everyRow(c))).toBe(rows)
  }

  it('aborted before every write, after the last, and once every write was accepted: failed; reopened, the old head and every row stand', async () => {
    const writes = await writesOf()
    expect(writes).toBeGreaterThanOrEqual(6)
    for (let n = 0; n <= writes + 1; n++) {
      let done = false
      const { s, v, a, change, rows } = await prepared({
        atWrite: (at) => {
          if (done) return
          if (n <= writes && at.writes === n) {
            done = true
            at.tx.abort()
            return true
          }
          if (n > writes && at.last) {
            done = true
            // a request after all others: when it answers, every write was accepted, and the transaction still ends
            at.os.count().onsuccess = () => at.tx.abort()
          }
        },
      })
      const before = await s.dump()
      await rejects(a.commit(v, change), 'failed')
      expect(done).toBe(true)
      await unchanged(s, v, rows, before)
      // the same store goes on
      await ok(a.commit(v, change))
      checkPages(await s.pages())
    }
  })

  it('a request error at every write: failed, nothing stands', async () => {
    const writes = await writesOf()
    for (let n = 0; n <= writes; n++) {
      const { s, v, a, change, rows } = await prepared({ atWrite: (at) => void (at.writes === n && at.os.add('x', 'state')) })
      const before = await s.dump()
      await rejects(a.commit(v, change), 'failed')
      await unchanged(s, v, rows, before)
    }
  })

  it('the connection lost at every write: unknown; read anew it is all of the commit or nothing, and the stock takes the next commit', async () => {
    const writes = await writesOf()
    for (let n = 0; n <= writes; n++)
      for (const ends of n === writes ? ['aborted', 'completed'] : ['aborted']) {
        const { s, v, a, change, rows } = await prepared({
          atWrite: (at) => {
            if (at.writes !== n) return
            at.lose()
            if (ends === 'completed') return
            at.tx.abort()
            return true
          },
        })
        const before = await s.dump()
        await rejects(a.commit(v, change), 'unknown')
        await rejects(a.readHead(), 'failed')
        const c = s.connect()
        const h = await c.readHead()
        if (h.kind !== 'records') throw new Error(h.kind)
        // resolved from the store: the attempt's own row says which
        const attempt = await c.get(['l/000002'], h.version)
        if (ends === 'aborted') {
          await unchanged(s, v, rows, before)
          expect(attempt).toEqual({ ok: true, rows: [] })
        } else {
          expect([h.head, h.version === v]).toEqual(['h1', false])
          expect(attempt).toEqual({ ok: true, rows: [{ key: 'l/000002', value: 'attempt' }] })
        }
        checkPages(await s.pages())
        await ok(c.commit(h.version, write('h2', { put: [{ key: 'l/000003', value: 'next' }] })))
        checkPages(await s.pages())
      }
  })

  it('a foreign commit that cuts the same pages between its reading and its transaction: conflict, nothing of it is written', async () => {
    const { s, change } = await prepared()
    const b = s.connect()
    // the foreign commit changes pages this one stands on, and pages it does not
    for (const foreign of [write('hB', { put: [sized(key(4), 6000), sized(key(35), 6000)] }), write('hB', { put: [{ key: key(79), value: 'b' }] }), write('hB')]) {
      const t = await stock(s.idb)
      const w = await ok(t.connect().commit(null, { kind: 'create', head: 'h0', lock: LOCK, put: await everyRow(b) }))
      const hold = t.driver.hold!('commit')
      const p = t.connect().commit(w, change)
      await hold.reached
      await ok(t.connect(undefined).commit(w, foreign))
      const before = await t.dump()
      hold.release()
      expect(await p).toEqual({ ok: false, reason: 'conflict' })
      expect(await t.dump()).toBe(before)
      checkPages(await t.pages())
    }
  })
})

describe('against a plain map', () => {
  const seen = { split: 0, merge: 0, large: 0, resting: 0, empty: 0, crossedUp: 0, crossedDown: 0, front: 0, back: 0 }

  const sequence = async (seed: number) => {
    const rnd = random(seed)
    const int = (n: number) => Math.floor(rnd() * n)
    const pick = <T,>(xs: readonly T[]): T => xs[int(xs.length)]!
    const s = await stock()
    let conns = [s.connect(), s.connect()]
    const model = new Map<string, string>()
    // a key space with room before, between and after
    const span = pick([12, 60, 250])
    const anyKey = () => `k/${String(int(span) * 10 + (rnd() < 0.2 ? int(10) : 0)).padStart(5, '0')}`
    const size = () =>
      pick([
        () => int(120),
        () => 300 + int(1200),
        () => 1000 + int(2000),
        // around the two limits of a row alone
        () => 3050 + int(1200),
        () => ROW_ALONE - 12 - ROW_FRAME - 3 + int(12),
        () => 4200 + int(16_000),
      ])()
    const value = () => {
      const c = pick(['x', 'y', 'ü', '"', '\n', '🌍'])
      return c.repeat(Math.ceil(size() / new TextEncoder().encode(c).length))
    }
    const parts = () => {
      const put: Row[] = [], add: Row[] = [], del: string[] = []
      const used = new Set<string>()
      const way = rnd()
      const present = [...model.keys()].sort()
      if (way < 0.06) return { put, add, del: present }
      if (way < 0.16) {
        // a stretch of neighbours goes
        const at = int(present.length + 1)
        return { put, add, del: present.slice(at, at + 1 + int(20)) }
      }
      for (let n = 1 + int(pick([2, 8, 40])); n > 0; n--) {
        const known = present.length > 0 && rnd() < 0.5
        const k = known ? pick(present) : rnd() < 0.05 ? pick(['a', 'zz']) + int(5) : anyKey()
        if (used.has(k)) continue
        used.add(k)
        if (rnd() < 0.3) del.push(k)
        else if (model.has(k) || rnd() < 0.5) put.push({ key: k, value: value() })
        else add.push({ key: k, value: value() })
      }
      return { put, add, del }
    }
    const apply = (c: { put: Row[]; add: Row[]; del: string[] }) => {
      for (const r of [...c.put, ...c.add]) model.set(r.key, r.value)
      for (const k of c.del) model.delete(k)
    }
    let v: string
    let before: string[] = ['']
    const agree = async (where: string) => {
      const want = [...model].map(([k, value]) => ({ key: k, value })).sort((a, b) => (a.key < b.key ? -1 : 1))
      const same = (got: readonly Row[], w: readonly Row[], what: string) => {
        if (got.length !== w.length || !got.every((r, i) => r.key === w[i]!.key && r.value === w[i]!.value)) throw new Error(`${where}: ${what}: got ${short(got).slice(0, 600)} want ${short(w).slice(0, 600)}`)
      }
      const c = pick(conns)
      same(await everyRow(c, pick([1, 3, 17, 100, 500])), want, 'scan of everything')
      const ks = [...new Set(Array.from({ length: 12 }, () => (want.length > 0 && rnd() < 0.7 ? pick(want).key : anyKey())))]
      const g = await c.get(ks, v)
      if (!g.ok) throw new Error(`${where}: get conflicts`)
      same(g.rows, ks.flatMap((k) => (model.has(k) ? [{ key: k, value: model.get(k)! }] : [])), 'get')
      for (let i = 0; i < 3; i++) {
        const [from, to] = [anyKey(), anyKey()].sort() as [string, string]
        const after = rnd() < 0.5 ? anyKey() : undefined
        const limit = 1 + int(30)
        const range = { from, limit, ...(rnd() < 0.7 ? { to } : {}), ...(after === undefined ? {} : { after }) }
        const r = await c.scan(range, v)
        if (!r.ok) throw new Error(`${where}: scan conflicts`)
        const w = want.filter((x) => x.key >= from && (range.to === undefined || x.key < range.to) && (after === undefined || x.key > after))
        same(r.rows, w.slice(0, limit), `scan ${JSON.stringify(range)}`)
        if (r.more !== w.length > limit) throw new Error(`${where}: more is ${r.more}`)
      }
      const pages = await s.pages()
      checkPages(pages)
      const now = pages.map((p) => p.low)
      if (now.some((l) => !before.includes(l))) seen.split++
      if (before.some((l) => !now.includes(l))) seen.merge++
      if (pages.some((p) => p.size > ROW_ALONE && p.n === 1)) seen.large++
      if (pages.some((p) => p.n === 1 && p.size <= ROW_ALONE && p.size > 3 * 1024)) seen.resting++
      if (model.size === 0) seen.empty++
      before = now
    }
    const note = (c: { put: Row[]; add: Row[] }) => {
      const over = (k: string, x: string) => k.length + new TextEncoder().encode(x).length + ROW_FRAME > ROW_ALONE
      const ks = [...model.keys()].sort()
      for (const r of [...c.put, ...c.add]) {
        const was = model.get(r.key)
        if (was !== undefined && !over(r.key, was) && over(r.key, r.value)) seen.crossedUp++
        if (was !== undefined && over(r.key, was) && !over(r.key, r.value)) seen.crossedDown++
        if (was === undefined && ks.length > 0 && r.key < ks[0]!) seen.front++
        if (was === undefined && ks.length > 0 && r.key > ks[ks.length - 1]!) seen.back++
      }
    }
    if (seed % 3 === 0) {
      // a stock that moved: its first rows staged beside the old value, then activated
      const old = s.oldPort()
      if (!(await old.commit(null, { codec: 1 } as never)).ok) throw new Error('old port')
      old.close()
      v = ((await conns[0]!.readHead()) as { version: string }).version
      for (let i = 0; i < 5; i++) {
        const c = parts()
        v = await ok(pick(conns).commit(v, { kind: 'stage', progress: `p${i}`, ...c }))
        apply(c)
        await agree(`stage ${i}`)
      }
      const c = parts()
      v = await ok(pick(conns).commit(v, { kind: 'activate', head: 'h', lock: LOCK, ...c }))
      apply(c)
    } else {
      const { put, add } = parts()
      v = await ok(conns[0]!.commit(null, { kind: 'create', head: 'h', lock: LOCK, put, add }))
      apply({ put, add, del: [] })
    }
    await agree('the first head')
    for (let i = 0; i < 25; i++) {
      const c = parts()
      note(c)
      const stale = v
      v = await ok(pick(conns).commit(v, write(`h${i}`, c)))
      apply(c)
      await agree(`commit ${i}`)
      if (rnd() < 0.1) expect(await pick(conns).commit(stale, write('stale', parts()))).toEqual({ ok: false, reason: 'conflict' })
      if (rnd() < 0.15) {
        for (const x of conns) x.close()
        conns = [s.connect(), s.connect()]
        await agree(`reopened after commit ${i}`)
      }
    }
    for (const x of conns) x.close()
    conns = [s.connect()]
    await agree('reopened at the end')
  }

  it('random sequences of commits: get and scan agree with the map and the page rules hold after every commit and reopening', { timeout: 600_000 }, async () => {
    const one = process.env.WOT_PAGES_SEED
    const seeds = one !== undefined ? [Number(one)] : Array.from({ length: Number(process.env.WOT_PAGES_RUNS ?? 60) }, (_, i) => i + 1)
    for (const seed of seeds) {
      try {
        await sequence(seed)
      } catch (e) {
        throw new Error(`WOT_PAGES_SEED=${seed}: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
      }
    }
    // the sequences reach what they are for
    if (one === undefined) for (const [what, n] of Object.entries(seen)) expect(n, `${what}: ${JSON.stringify(seen)}`).toBeGreaterThan(10)
  })

  it('sizes at every limit, whole pages and their edges deleted, on changePages alone: every plan is held to what it opened, the rows are the map\'s, the page rules hold', { timeout: 600_000 }, async () => {
    const K = 1024
    const edge = [17, 200, K, 3 * K - 1, 3 * K, 3 * K + 1, 4 * K - 1, 4 * K, 4 * K + 1, 14 * K - 1, 14 * K, 14 * K + 1, 16 * K - 1, 16 * K, 16 * K + 1, 2 * K, 2 * K + 1, 7 * K, 3500]
    const pools = [edge, [3 * K + 1, 4 * K, 3000], [4 * K, 14 * K + 1, 17], [3 * K, 1500, 2500, 3 * K + 1]]
    const enc = new TextEncoder()
    const reached = { whole: 0, edges: 0, lone: 0, neighbours: 0, resting: 0 }
    for (let seed = 1; seed <= Number(process.env.WOT_PAGES_RUNS ?? 60) * 4; seed++) {
      const rnd = random(seed)
      const int = (n: number) => Math.floor(rnd() * n)
      const pick = <T,>(xs: readonly T[]): T => xs[int(xs.length)]!
      const store = new Map<string, { bytes: Uint8Array<ArrayBuffer>; n: number; size: number }>()
      const model = new Map<string, string>()
      const put = (p: Page<string>) => store.set(p.low, { bytes: encodePage(p.high, p.rows), n: p.n, size: p.size })
      put(cut<string>('', null, [])[0]!)
      const at = () => [...store.keys()].sort()
      const open = (low: string, all = at()): Page<string> => {
        const { bytes, n, size } = store.get(low)!
        const high = all[all.indexOf(low) + 1] ?? null
        return { low, high, n, size, rows: decodePage(bytes, { low, high, n, size }), stored: low }
      }
      const row = (k: string, size: number): PageRow => {
        const room = Math.max(0, size - k.length - ROW_FRAME)
        const c = pick(['x', 'ü', '€', '🌍', '\u0000', '"', '\uFEFF'])
        const v = c.repeat(Math.floor(room / enc.encode(c).length))
        const value = v + 'z'.repeat(room - enc.encode(v).length)
        return { key: k, value, bytes: room }
      }
      const pool = pick(pools)
      const span = pick([6, 30, 200])
      for (let i = 0; i < 25; i++) {
        const [set, del] = [new Map<string, PageRow>(), new Set<string>()]
        const lows = at()
        const way = rnd()
        for (const low of way < 0.45 ? lows : []) {
          const p = open(low, lows)
          if (p.rows.length === 0 || rnd() < 0.5) continue
          if (way < 0.15) {
            reached.whole++
            for (const r of p.rows) del.add(r.key)
          } else if (way < 0.3) {
            reached.edges++
            del.add(p.rows[rnd() < 0.5 ? 0 : p.rows.length - 1]!.key)
          } else if (p.n === 1) {
            reached.lone++
            set.set(p.rows[0]!.key, row(p.rows[0]!.key, pick([17, 100, 3 * K, 3 * K + 1, 4 * K, 4 * K + 1])))
          }
        }
        for (let n = way < 0.45 ? int(3) : 1 + int(pick([2, 10, 60])); n > 0; n--) {
          const k = pick(['k/', 'K/', 'k.', 'k-', 'k_', '-', 'zz/']) + String(int(span)).padStart(3, '0')
          if (set.has(k) || del.has(k)) continue
          if (rnd() < 0.35) del.add(k)
          else set.set(k, row(k, rnd() < 0.7 ? pick(pool) : 17 + int(5000)))
        }
        const looked = new Set([...set.keys(), ...del].map((k) => lows.filter((l) => l <= k).pop()!))
        const after = (await changePages<string>([...looked].sort().map((l) => open(l, lows)), { set, del }, {
          near: async (asks) => {
            const got = asks.flatMap((a) => ('from' in a ? lows.slice(lows.indexOf(a.from)).slice(0, a.count) : lows.slice(0, lows.indexOf(a.before)).slice(-a.count)))
            for (const l of got) looked.add(l)
            reached.neighbours++
            return got.map((l) => open(l, lows))
          },
        }))!
        const stay = new Set(after.flatMap((p) => (p.stored === null ? [] : [p.low])))
        for (const l of looked) if (!stay.has(l)) store.delete(l)
        for (const p of after) {
          if (p.stored !== null) continue
          if (store.has(p.low)) throw new Error(`seed ${seed}, commit ${i}: the page at '${p.low}' written over unopened`)
          put(p)
        }
        for (const [k, r] of set) model.set(k, r.value)
        for (const k of del) model.delete(k)
        const pages = at().map((l) => open(l))
        try {
          checkPages(pages)
        } catch (e) {
          throw new Error(`seed ${seed}, commit ${i}: ${(e as Error).message}`, { cause: e })
        }
        if (pages.some(isResting)) reached.resting++
        const got = pages.flatMap((p) => p.rows)
        const want = [...model].sort((x, y) => (x[0] < y[0] ? -1 : 1))
        if (got.length !== want.length || !got.every((r, j) => r.key === want[j]![0] && r.value === want[j]![1])) throw new Error(`seed ${seed}, commit ${i}: the rows differ`)
      }
    }
    for (const [what, n] of Object.entries(reached)) expect(n, `${what}: ${JSON.stringify(reached)}`).toBeGreaterThan(10)
  })

  it('two orders of the same changes: the reads agree, whatever the pages', async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const rnd = random(seed * 1000)
      const rows = Array.from({ length: 90 }, (_, i) => ({ key: key(i), value: String(i).repeat(Math.ceil((rnd() < 0.2 ? 3000 + rnd() * 4000 : rnd() * 1500) / String(i).length)) }))
      const gone = rows.filter(() => rnd() < 0.3).map((r) => r.key)
      const inOrder = async (order: Row[], step: number) => {
        const s = await stock()
        const a = s.connect()
        let v = await ok(a.commit(null, { kind: 'create', head: 'h', lock: LOCK }))
        for (let i = 0; i < order.length; i += step) v = await ok(a.commit(v, write('h', { add: order.slice(i, i + step) })))
        for (let i = 0; i < gone.length; i += step) v = await ok(a.commit(v, write('h', { del: gone.slice(i, i + step) })))
        checkPages(await s.pages())
        return { a, pages: (await lows(s)).join() }
      }
      const shuffled = [...rows].map((r) => [rnd(), r] as const).sort((x, y) => x[0] - y[0]).map((x) => x[1])
      const [x, y, z] = [await inOrder(rows, 90), await inOrder([...rows].reverse(), 7), await inOrder(shuffled, 3)]
      const want = rows.filter((r) => !gone.includes(r.key))
      for (const o of [x, y, z]) {
        const got = await everyRow(o.a, 13)
        expect(got.length === want.length && got.every((r, i) => r.key === want[i]!.key && r.value === want[i]!.value), `seed ${seed}`).toBe(true)
        const g = await o.a.get(rows.map((r) => r.key))
        expect(g.ok && short(g.rows), `seed ${seed}`).toBe(short(want))
      }
    }
  })
})

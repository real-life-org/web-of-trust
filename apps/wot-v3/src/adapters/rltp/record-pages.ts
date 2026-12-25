// The pages of the record store over IndexedDB (record-store-idb.ts): how rows are packed into pages, how a page
// is written as bytes, and what a commit rewrites. Pure of IndexedDB and of sealing: the adapter reads, opens,
// seals and writes; everything that decides the shape of the pages is here.
//
// A page covers a range of keys [low, high) and holds every row of it, in key order. The pages of a stock are
// one unbroken chain: the first has the low '' (no row key is empty), each `high` is the next page's `low`, the
// last has `high` null (no end). A stock without rows is one empty page. `low` is where the page is stored,
// `high` stands inside its bytes: so a missing page, a page put in between, and a page of an earlier cut of the
// chain are found by whoever reads the page and the low of the next one.
//
// Sizes. A row counts its key, its value (UTF-8) and ROW_FRAME for what stands beside them in the page; a page
// counts its rows.
//   - a row over ROW_ALONE is large: it stands in a page of its own, whatever its size;
//   - every other page holds at most PAGE_TARGET.
//
// Split. A page over PAGE_TARGET, or one that mixes a large row with others, is cut again: large rows alone, the
// small rows between them packed in key order up to PAGE_FILL, below the target.
//
// Merge. Take a window of 2 to WINDOW neighbouring pages without a large one. If its rows, packed up to
// PAGE_FILL, need fewer pages than they stand in, they are packed anew. After every commit no such window is
// left (the window rule), and no page is empty unless it is the only one.
//
// Hysteresis. Both ways between one page and two take a change of some size, never a small one back and forth:
//   - a merge leaves no page over PAGE_FILL, so PAGE_TARGET - PAGE_FILL (2 KiB) have to be added to a page
//     before it splits again;
//   - a row that shrank under ROW_ALONE but is still over ROW_RESTS (3 KiB) keeps the page it has alone (it
//     "rests"), unless a second such page stands in the same window.
//
// Bound on the number of pages. Of W = WINDOW pages in a row without a large or a resting one, the first W - 1
// of their packing are each fuller than PAGE_FILL minus one row. So a run of small rows between two large ones,
// S bytes in total, none of its rows over r, stands in fewer than
//     W / (W - 1) * (S / (PAGE_FILL - r) + 1)
// pages; for the largest r (ROW_ALONE) that is 2.14 * S / PAGE_TARGET + 1.34, for rows of 1 KiB
// 1.64 * S / PAGE_TARGET + 1.34. With resting pages (rows between 3 and 4 KiB) four in a row hold over 13 KiB:
// fewer than 4.93 * S / PAGE_TARGET + 4. A large row adds its own page. No sequence of commits goes over it,
// because every commit restores the window rule wherever it could have broken it.
//
// Which windows a commit has to look at: only those with a page that lost something. The least number of pages
// that rows need in order never falls when rows are added or grow, so a window that kept the rule keeps it; a
// commit that only adds to pages reads no neighbour.

import type { RecordKey } from '@real-life/trust-protocol'

const KIB = 1024
/** what a page of small rows holds at most */
export const PAGE_TARGET = 16 * KIB
/** what a cut or a merge fills a page to */
export const PAGE_FILL = 14 * KIB
/** a row over this stands alone in its page */
export const ROW_ALONE = 4 * KIB
/** a row over this that stands alone already stays so */
export const ROW_RESTS = 3 * KIB
/** how many neighbouring pages a merge looks at together */
export const WINDOW = 4
/** a row's part of the page beside its key and value: in the index the key's quotes, two commas and the length of
 *  the value (at most six digits), rounded up */
export const ROW_FRAME = 16

export interface PageRow {
  readonly key: RecordKey
  readonly value: string
  /** the UTF-8 length of `value` */
  readonly bytes: number
}
export const rowSize = (r: PageRow): number => r.key.length + r.bytes + ROW_FRAME
const sizeOf = (rows: readonly PageRow[]): number => rows.reduce((n, r) => n + rowSize(r), 0)

/** A page as a commit works on it, always with its rows: opened, or cut here. There is no page known by its record
 *  alone, so nothing below can decide by a count nobody checked. `S`: what the adapter keeps of the stored record. */
export interface Page<S> {
  readonly low: string
  readonly high: string | null
  /** number of rows, and their size: of `rows` */
  readonly n: number
  readonly size: number
  readonly rows: readonly PageRow[]
  /** the record it was read from, while it stands as it is stored; null for one to be written */
  readonly stored: S | null
}

export const isLarge = (p: { n: number; size: number }): boolean => p.n === 1 && p.size > ROW_ALONE
export const isResting = (p: { n: number; size: number }): boolean => p.n === 1 && p.size > ROW_RESTS && p.size <= ROW_ALONE

/** rows packed in order, each part at most `fill` (a larger row alone in its part) */
export function pack(rows: readonly PageRow[], fill: number): PageRow[][] {
  const parts: PageRow[][] = []
  let part: PageRow[] = []
  let size = 0
  for (const r of rows) {
    const s = rowSize(r)
    if (part.length > 0 && size + s > fill) {
      parts.push(part)
      part = []
      size = 0
    }
    part.push(r)
    size += s
  }
  if (part.length > 0) parts.push(part)
  return parts
}

/** the parts as pages over [low, high): the first keeps `low`, every other begins at its first key */
function pagesOver<S>(low: string, high: string | null, parts: readonly (readonly PageRow[])[]): Page<S>[] {
  const lowOf = (i: number): string => (i === 0 ? low : (parts[i]![0] as PageRow).key)
  return parts.map((rows, i) => ({ low: lowOf(i), high: i + 1 < parts.length ? lowOf(i + 1) : high, n: rows.length, size: sizeOf(rows), rows, stored: null }))
}

/** the rows of one page's range as pages that keep to the sizes: one where they fit, else cut */
export function cut<S>(low: string, high: string | null, rows: readonly PageRow[]): Page<S>[] {
  const parts: PageRow[][] = []
  let run: PageRow[] = []
  const endRun = () => {
    if (run.length > 0) parts.push(...(sizeOf(run) <= PAGE_TARGET ? [run] : pack(run, PAGE_FILL)))
    run = []
  }
  for (const r of rows) {
    if (rowSize(r) > ROW_ALONE) {
      endRun()
      parts.push([r])
    } else run.push(r)
  }
  endRun()
  return pagesOver(low, high, parts.length === 0 ? [[]] : parts)
}

/** neighbours a commit asks for: `count` pages before the page at `low`, or from the page at `from` on */
export type Near = { readonly before: string; readonly count: number } | { readonly from: string; readonly count: number }

export interface PageSource<S> {
  /** stored pages, opened and checked; null when the stock is no longer the one the commit reads */
  near(asks: readonly Near[]): Promise<Page<S>[] | null>
}

export interface RowChanges {
  readonly set: ReadonlyMap<RecordKey, PageRow>
  readonly del: ReadonlySet<RecordKey>
}

/** A commit's changes as `changed` reads them: the rows it sets in key order, sorted once for all of its pages. */
export interface SortedChanges {
  readonly set: readonly PageRow[]
  readonly del: ReadonlySet<RecordKey>
}
export const inKeyOrder = (c: RowChanges): SortedChanges => ({ set: [...c.set.values()].sort((a, b) => (a.key < b.key ? -1 : 1)), del: c.del })

/** where the first of `xs` stands that is not `before`; all that are `before` stand ahead of the others */
function firstNot<T>(xs: readonly T[], before: (x: T) => boolean): number {
  let from = 0
  let to = xs.length
  while (from < to) {
    const mid = (from + to) >>> 1
    if (before(xs[mid]!)) from = mid + 1
    else to = mid
  }
  return from
}

/** The changes on the rows of one page, whether anything changed, and whether something was lost (a row gone or
 *  smaller). Its rows and the set rows of its range are merged, both in key order: a commit costs each page its own
 *  rows and changes, never all changes of the commit. A key both set and deleted is set. */
export function changed(p: { readonly low: string; readonly high: string | null; readonly rows: readonly PageRow[] }, c: SortedChanges): { rows: PageRow[]; any: boolean; lost: boolean } {
  let any = false
  let lost = false
  const out: PageRow[] = []
  let at = firstNot(c.set, (r) => r.key < p.low)
  /** the set rows before `end` that no row of the page stands for */
  const addUntil = (end: string | null) => {
    for (; at < c.set.length && (end === null || c.set[at]!.key < end); at++) {
      any = true
      out.push(c.set[at]!)
    }
  }
  for (const r of p.rows) {
    addUntil(r.key)
    const next = c.set[at]?.key === r.key ? c.set[at++] : undefined
    const gone = c.del.has(r.key)
    if (next || gone) any = true
    if (gone || (next && next.bytes < r.bytes)) lost = true
    if (next) out.push(next)
    else if (!gone) out.push(r)
  }
  addUntil(p.high)
  return { rows: out, any, lost }
}

type Work<S> = Page<S> & {
  /** may break the window rule: windows with it are looked at */
  readonly lost: boolean
}

/** Pages still to be looked at, the leftmost first, each once. A page taken out of the strip meanwhile may be among
 *  them: whoever takes one looks whether it still stands. */
function toLookAt<P extends { readonly low: string }>(pages: readonly P[]): { add(p: P): void; next(): P | undefined } {
  // the leftmost at the end: it is taken without moving the others, and what is added stands mostly near it
  const left = [...pages].reverse()
  return {
    add(p) {
      const at = firstNot(left, (x) => x.low > p.low)
      left.splice(at, left[at]?.low === p.low ? 1 : 0, p)
    },
    next: () => left.pop(),
  }
}

/**
 * The pages after a commit's changes, from the stored pages its keys fall in (`touched`, opened, in key order).
 * Answers every page looked at, in key order: those with `stored` null are to be written, a page looked at that
 * is not in the answer is gone. Null when the source says the stock moved.
 *
 * The order of the steps decides the pages: first every neighbour a window could need, then the leftmost empty page,
 * then the leftmost window of the largest length that packs into fewer pages, and from the beginning after each step.
 * What was looked at once and gave nothing gives nothing until a page it rests on changes: a page asks for neighbours
 * by the WINDOW - 1 pages on either side of it, a window packs by its own pages. So after a step only the pages and
 * windows around it are looked at again, in the same order, and what is looked at is pages plus
 * steps, not pages times steps (a step still moves the references behind it in the arrays).
 */
export async function changePages<S>(touched: readonly Page<S>[], changes: RowChanges, source: PageSource<S>): Promise<Page<S>[] | null> {
  const sorted = inKeyOrder(changes)
  const strip: Work<S>[] = touched.flatMap((p) => {
    const { rows, any, lost } = changed(p, sorted)
    // a deletion of keys without a row: the page stands as it is
    if (!any) return [{ ...p, lost: false }]
    const parts = cut<S>(p.low, p.high, rows)
    // kept whole and nothing lost: the window rule holds as before, unless the page rests or rested alone
    const dirty = lost || parts.length > 1 || isResting(p) || isResting(parts[0]!)
    return parts.map((x) => ({ ...x, lost: dirty }))
  })
  const joined = (i: number): boolean => i >= 0 && i + 1 < strip.length && strip[i]!.high === strip[i + 1]!.low

  /** where a page stands, or -1 when it was replaced */
  const placeOf = (p: Work<S>): number => {
    const at = firstNot(strip, (x) => x.low < p.low)
    return strip[at] === p ? at : -1
  }
  const mayGoIn = (p: Page<S>): boolean => p.n === 0 && !(p.low === '' && p.high === null)

  const asking = toLookAt(strip)
  const empty = toLookAt(strip.filter(mayGoIn))
  /** by the page a window begins at, the largest windows first */
  const windows = Array.from({ length: WINDOW - 1 }, (_, i) => ({ len: WINDOW - i, starts: toLookAt(strip) }))
  /** `count` pages from `at` on are new in the strip: they, and what rests on them, are to be looked at */
  const renewed = (at: number, count: number) => {
    const each = (from: number, to: number, look: (p: Work<S>) => void) => strip.slice(Math.max(0, from), to).forEach(look)
    each(at - (WINDOW - 1), at + count + (WINDOW - 1), asking.add)
    each(at, at + count, (p) => mayGoIn(p) && empty.add(p))
    for (const { len, starts } of windows) each(at - (len - 1), at + count, starts.add)
  }

  /** neighbours still unknown that a window with a lost page could take in */
  const missing = (): Near[] => {
    const asks = new Map<string, Near>()
    const asked = new Set<Work<S>>()
    for (let p = asking.next(); p; p = asking.next()) {
      const at = placeOf(p)
      if (at < 0 || !p.lost || isLarge(p)) continue
      for (const step of [-1, 1] as const) {
        let i = at
        for (let left = WINDOW - 1; left > 0; left--) {
          const edge = strip[i]!
          if (step < 0 ? edge.low === '' : edge.high === null) break
          if (!joined(step < 0 ? i - 1 : i)) {
            const id = step < 0 ? `<${edge.low}` : `>${edge.high}`
            if ((asks.get(id)?.count ?? 0) < left) asks.set(id, step < 0 ? { before: edge.low, count: left } : { from: edge.high as string, count: left })
            asked.add(p)
            break
          }
          i += step
          // a large page ends every window; an empty page still needs its direct neighbour, which is this one
          if (isLarge(strip[i]!)) break
        }
      }
    }
    // until its neighbours are there, a page asks again
    asked.forEach(asking.add)
    return [...asks.values()]
  }
  const replace = (at: number, len: number, by: Page<S>[]) => {
    const old = strip.slice(at, at + len)
    // a part that is a stored page as it stands is not written again
    const kept = by.map((p) => {
      const same = old.find((o) => o.stored !== null && o.low === p.low && o.high === p.high && o.n === p.n && o.rows.every((r, i) => r === p.rows[i]))
      return { ...(same ?? p), lost: true }
    })
    strip.splice(at, len, ...kept)
    renewed(at, kept.length)
  }

  /** an empty page goes into the smaller of its neighbours (the cheaper one to write); true when one did */
  const absorbEmpty = (): boolean => {
    for (let p = empty.next(); p; p = empty.next()) {
      const at = placeOf(p)
      if (at < 0) continue
      const sides = [at - 1, at + 1].filter((i) => joined(Math.min(i, at)))
      const into = sides.sort((a, b) => strip[a]!.size - strip[b]!.size)[0]!
      const first = Math.min(at, into)
      replace(first, 2, pagesOver(strip[first]!.low, strip[first + 1]!.high, [strip[into]!.rows]))
      return true
    }
    return false
  }
  /** one window that packs into fewer pages is packed; true when one was */
  const mergeOne = (): boolean => {
    for (const { len, starts } of windows)
      for (let p = starts.next(); p; p = starts.next()) {
        const at = placeOf(p)
        if (at < 0 || at + len > strip.length) continue
        const w = strip.slice(at, at + len)
        if (!w.some((x) => x.lost) || !w.every((_, i) => i === len - 1 || joined(at + i)) || !mayMerge(w)) continue
        const parts = pack(w.flatMap((x) => x.rows), PAGE_FILL)
        if (parts.length >= len) continue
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
      /** the page before the place of `low` is the only one that could cover it */
      const covered = (low: string) => {
        const p = strip[firstNot(strip, (x) => x.low <= low) - 1]
        return p !== undefined && (p.high === null || low < p.high)
      }
      const fresh = new Map(got.filter((p) => !covered(p.low)).map((p) => [p.low, { ...p, lost: false }]))
      if (fresh.size === 0) throw new Error('record pages: a neighbour asked for did not come')
      for (const p of fresh.values()) {
        const at = firstNot(strip, (x) => x.low < p.low)
        strip.splice(at, 0, p)
        renewed(at, 1)
      }
      continue
    }
    if (absorbEmpty() || mergeOne()) continue
    return strip
  }
}

/** What a commit does to the pages that stand: `replaced` in stretches (pages that follow one another, and where the
 *  last of them ends), the lows it writes a page at, the lows it deletes. */
export interface PageWrites<S> {
  readonly replaced: ReadonlyArray<{ readonly pages: readonly S[]; readonly end: string | null }>
  readonly put: readonly string[]
  readonly del: readonly string[]
}

/**
 * The rule every commit's writes are held to, whatever planned them: no page is written over, deleted or passed off
 * as empty that was not opened for this commit. Throws with the first breach; then nothing is written.
 *   - every replaced page was opened (`opened`, which only the opening of a page's seal can make true);
 *   - every page deleted is a replaced one;
 *   - every page written lies in the range of a replaced stretch, where no other page stands (the transaction holds the
 *     stretch to that), or the stock has no page yet (`first`).
 */
export function holdToOpened<S extends { readonly low: string }>(w: PageWrites<S>, opened: (page: S) => boolean, first: boolean): void {
  const lows = new Set<string>()
  for (const p of w.replaced.flatMap((x) => x.pages)) {
    if (!opened(p)) throw new Error(`record pages: the page at '${p.low}' would be replaced unopened`)
    lows.add(p.low)
  }
  for (const low of w.del) if (!lows.has(low)) throw new Error(`record pages: the page at '${low}' would be deleted unopened`)
  if (first) return
  for (const low of w.put)
    if (!w.replaced.some((x) => low >= (x.pages[0] as S).low && (x.end === null || low < x.end))) throw new Error(`record pages: a page would be written at '${low}', outside the pages opened`)
}

/** Whether a window may be packed anew, by its sizes alone: no large page, not one resting page, and few enough
 *  bytes for one page less. (The packing itself decides: rows do not divide.) */
export function mayMerge(w: readonly { n: number; size: number }[]): boolean {
  if (w.some(isLarge) || w.filter(isResting).length === 1) return false
  return w.reduce((n, p) => n + p.size, 0) <= (w.length - 1) * PAGE_FILL
}

// ---------------------------------------------------------------------------------------------------
// A page as bytes: the length of the index (four bytes, big-endian), the index, then the values' UTF-8 one after
// another in the order of the index, and nothing after them. The index is the JSON of [high, key, bytes, key, bytes,
// ...], `bytes` the length of the key's value. So a value is written as it is, without escapes, and found by adding up
// the lengths before it.
//
// Every value is decoded to a string of its own. Cut out of one text of the page instead, each would keep the whole
// page in memory for as long as anyone holds it.

const INDEX_AT = 4
const toUtf8 = new TextEncoder()
/** malformed UTF-8 throws, and a leading U+FEFF is part of the text */
const fromUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** The page that ends at `high` with these rows. Throws when a row's `bytes` is not the length of its value: what is
 *  written is what `decodePage` reads. */
export function encodePage(high: string | null, rows: readonly PageRow[]): Uint8Array<ArrayBuffer> {
  const index = toUtf8.encode(JSON.stringify([high, ...rows.flatMap((r) => [r.key, r.bytes])]))
  const out = new Uint8Array(INDEX_AT + index.length + rows.reduce((n, r) => n + r.bytes, 0))
  new DataView(out.buffer).setUint32(0, index.length)
  out.set(index, INDEX_AT)
  let at = INDEX_AT + index.length
  for (const r of rows) {
    const { read, written } = toUtf8.encodeInto(r.value, out.subarray(at, at + r.bytes))
    if (read !== r.value.length || written !== r.bytes) throw new Error('record pages: a row counts another length than its value has')
    at += r.bytes
  }
  return out
}

/** The rows of the page [low, high) from its bytes, held to what its record and the next page say of it (`high`,
 *  `n`, `size`). Throws an Error with what differs: every length is held to the bytes that are there before anything
 *  is read with it, and at the end none may be left over. */
export function decodePage(page: Uint8Array<ArrayBuffer>, at: { readonly low: string; readonly high: string | null; readonly n: number; readonly size: number }): PageRow[] {
  if (page.length < INDEX_AT) throw new Error('it is no page')
  const values = INDEX_AT + new DataView(page.buffer, page.byteOffset, page.byteLength).getUint32(0)
  if (values > page.length) throw new Error('its index is longer than the page')
  const index = JSON.parse(fromUtf8.decode(page.subarray(INDEX_AT, values))) as unknown
  if (!Array.isArray(index) || index.length % 2 !== 1) throw new Error('it is no page')
  const high = index[0] as unknown
  if (high !== at.high) throw new Error(`it ends at ${high === null ? 'the end' : String(high)}, the next page begins at ${at.high ?? 'the end'}`)
  const rows: PageRow[] = []
  let last: string | null = null
  let size = 0
  let from = values
  for (let i = 1; i < index.length; i += 2) {
    const [key, bytes] = [index[i], index[i + 1]] as [unknown, unknown]
    if (typeof key !== 'string' || !Number.isInteger(bytes) || (bytes as number) < 0) throw new Error('it holds a row that is not one')
    const to = from + (bytes as number)
    if (to > page.length) throw new Error('a row reaches past the end of the page')
    if (key < at.low || (at.high !== null && key >= at.high) || (last !== null && key <= last)) throw new Error('a row stands outside its range or order')
    const row: PageRow = { key, value: fromUtf8.decode(page.subarray(from, to)), bytes: bytes as number }
    from = to
    last = key
    size += rowSize(row)
    rows.push(row)
  }
  if (from !== page.length) throw new Error('it holds more than its rows')
  if (rows.length !== at.n || size !== at.size) throw new Error('its record names another number or size of rows')
  return rows
}

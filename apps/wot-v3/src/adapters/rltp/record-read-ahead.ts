// The read-ahead of the record store over IndexedDB (record-store-idb.ts): while a consumer walks the whole stock
// scan by scan, the pages of the scans to come are read in one readonly transaction and opened as they arrive.
// This file holds what is asked for when, what is held, and when it is let go; the adapter opens the transaction,
// holds its token to the one asked for, opens the pages, and makes sure of the token again for every later scan (the
// argument stands there, at `scanAhead`).
//
// One transaction, one stretch. The adapter hands over the lows of the pages in key order; they are asked for with a
// getAll per PART pages, up to IN_FLIGHT pages at once. Every answer of the database frees a place and asks for the
// next part, inside its own callback, the only time a request may be placed. A stretch is what one transaction read:
// when it ends before the range does, the scan that needs more than it holds is not answered from it (`answer` gives
// null), the adapter answers that scan from a transaction of its own, and a new stretch may begin after it. So no
// answer is put together from two transactions.
//
// Bound on what is held. A page is counted from the moment it is asked for until a scan has taken its last row: with
// PAGE_TARGET while its size is not known (IndexedDB tells it with the page), then with its size. A part is asked for
// only while that sum, with the part, is at most AHEAD_BYTES. So the pages held never count more than
//     AHEAD_BYTES + IN_FLIGHT * (the largest page - PAGE_TARGET),
// 8 MiB for pages up to the target, and under 23.1 MiB if every page then in flight held a row of 256 KiB; beside it
// at most AHEAD_PAGES + 1 keys. A page's size counts its sealed bytes or, once open, its rows, never both: the sealed
// bytes are let go when it opens.
//
// A consumer slower than the database. At the bound nothing is asked for, and a transaction without a request ends.
// While a scan is waiting for rows, the place it frees comes at once, so the transaction is kept with a small request
// until there is room (`wait`). While no scan is waiting, it is not kept: it ends, and with it the stretch. It is
// never kept open for a consumer that may not come back, so a writer waits for it no longer than its reads take.
//
// Let go. `drop` forgets the pages and aborts the transaction, so what it had asked for is not read any more.

import { PAGE_TARGET, type PageRow } from './record-pages'

/** pages asked for with one getAll */
export const PART = 8
/** pages asked for and not arrived yet, at most */
export const IN_FLIGHT = 64
/** what the pages held may count (see the head of this file) */
export const AHEAD_BYTES = 8 * 1024 * 1024
/** pages of one stretch at most: the lows are listed before the first page is asked for */
export const AHEAD_PAGES = 4096

/** What a read-ahead holds now: for tests and measurements. */
export interface AheadState {
  /** pages arrived and not taken yet, and those of them that are open */
  readonly arrived: number
  readonly opened: number
  /** pages asked for that have not arrived */
  readonly inFlight: number
  /** what all of them count */
  readonly bytes: number
  /** whether its transaction may still have a request */
  readonly reading: boolean
}

/** Collects the rows of one answer; the one place that says where an answer ends (record-store-idb.ts, `answerOf`). */
export interface Answer<R> {
  /** offered every row in key order; `done`: the answer is complete, and this row is not part of it */
  take(row: PageRow): 'next' | 'done'
  /** the answer, once `take` said `done` or no row is left in the range */
  result(): R
}

/** What one transaction may read: the pages listed in it. */
export interface Stretch {
  readonly os: IDBObjectStore
  readonly keyOf: (low: string) => IDBValidKey
  readonly range: (from: string, to: string) => IDBKeyRange
  /** the lows of the pages, in key order; at least one */
  readonly lows: readonly string[]
  /** where the last of them ends */
  readonly end: string | null
  /** whether the range asked for ends with them */
  readonly whole: boolean
}

interface Held {
  /** what it counts: PAGE_TARGET until it arrived, then its size */
  bytes: number
  arrived: boolean
  open: boolean
  readonly rows: Promise<readonly PageRow[]>
}

export interface ReadAhead {
  /** Starts reading; called once, in a callback of the transaction the lows were read in. */
  start(of: Stretch): void
  /** The next answer, from the first row no answer has taken; null when it cannot be given from here: the stretch
   *  ended before it, a page did not come or did not open, or it was let go. Then it is of no more use. */
  answer<R>(to: Answer<R>): Promise<R | null>
  drop(): void
  readonly dropped: boolean
}

/** `P`: a page as stored. */
export function readAhead<P extends { readonly size: number }>(o: {
  /** a record as the database gave it, held to its shape; throws when it is no page */
  page(record: unknown): P
  /** opens a page and checks it */
  open(low: string, high: string | null, page: P): Promise<readonly PageRow[]>
  watch?: ((s: AheadState) => void) | undefined
}): ReadAhead {
  const held: Held[] = []
  let of: Stretch | null = null
  /** the first page not asked for */
  let next = 0
  let bytes = 0
  let inFlight = 0
  let arrived = 0
  let opened = 0
  /** how many rows of the first held page are given */
  let given = 0
  let dropped = false
  /** a scan is waiting for its answer */
  let asked = false
  /** the request that keeps the transaction until there is room */
  let kept: Promise<void> | null = null

  const tell = () => o.watch?.({ arrived, opened, inFlight, bytes, reading: inFlight > 0 || kept !== null })

  /** asks for as many parts as there is room for; only inside a callback of the transaction */
  const ask = () => {
    const s = of as Stretch
    while (!dropped && next < s.lows.length) {
      const n = Math.min(PART, s.lows.length - next)
      if (inFlight + n > IN_FLIGHT || bytes + n * PAGE_TARGET > AHEAD_BYTES) break
      part(s, next, n)
      next += n
    }
    if (!dropped && inFlight === 0 && kept === null && asked && next < s.lows.length) wait(s)
    tell()
  }
  const part = (s: Stretch, at: number, n: number) => {
    const lows = s.lows.slice(at, at + n)
    const recs = new Promise<readonly P[]>((ok, no) => {
      const r = s.os.getAll(s.range(lows[0] as string, lows[n - 1] as string)) as IDBRequest<unknown[]>
      r.onerror = () => no(r.error ?? new Error('IndexedDB request failed'))
      r.onsuccess = () => {
        if (dropped) return no(new Error('let go'))
        // the pages count from here with their own sizes, then this callback asks for what there is room for
        inFlight -= n
        // a page that did not come or is none: the scan that needs one of these is answered elsewhere
        let pages: P[] | null = null
        try {
          if (r.result.length === n) pages = r.result.map((x) => o.page(x))
        } catch {
          pages = null
        }
        if (pages !== null) {
          pages.forEach((rec, i) => {
            const h = mine[i] as Held
            bytes += rec.size - h.bytes
            h.bytes = rec.size
            h.arrived = true
          })
          arrived += n
          ok(pages)
        } else no(new Error('a page did not come'))
        ask()
      }
    })
    const mine = lows.map((low, i): Held => {
      const h: Held = {
        bytes: PAGE_TARGET,
        arrived: false,
        open: false,
        rows: recs.then(async (all) => {
          const rows = await o.open(low, s.lows[at + i + 1] ?? s.end, all[i] as P)
          if (dropped) throw new Error('let go')
          h.open = true
          opened++
          tell()
          return rows
        }),
      }
      // a page that fails is noticed by the scan that needs it, if one comes
      h.rows.catch(() => undefined)
      return h
    })
    held.push(...mine)
    inFlight += n
    bytes += n * PAGE_TARGET
  }
  /** one small request, answered by the next look for room; asked for again only while a scan waits */
  const wait = (s: Stretch) => {
    const r = s.os.getKey(s.keyOf(s.lows[0] as string))
    kept = new Promise<void>((ok) => {
      r.onsuccess = () => {
        kept = null
        ask()
        ok()
      }
      // the transaction is ending: nothing is asked for in it any more
      r.onerror = () => {
        kept = null
        ok()
      }
    })
  }
  const letGo = () => {
    const h = held.shift() as Held
    bytes -= h.bytes
    arrived--
    opened--
    given = 0
    tell()
  }

  const drop = () => {
    if (dropped) return
    dropped = true
    held.length = 0
    bytes = inFlight = arrived = opened = 0
    try {
      of?.os.transaction.abort()
    } catch {
      // it has ended
    }
    tell()
  }

  const answer = async <R>(to: Answer<R>): Promise<R | null> => {
    asked = true
    try {
      for (;;) {
        if (dropped) return null
        const first = held[0]
        if (first === undefined) {
          if (kept !== null) {
            await kept
            continue
          }
          // nothing is held, so nothing is in flight, and nothing can be asked for any more
          const s = of as Stretch
          return s.whole && next === s.lows.length ? to.result() : null
        }
        let rows: readonly PageRow[]
        try {
          rows = await first.rows
        } catch {
          return null
        }
        if (dropped) return null
        for (; given < rows.length; given++) {
          const r = rows[given] as PageRow
          if (to.take(r) === 'done') return to.result()
        }
        letGo()
      }
    } finally {
      asked = false
    }
  }

  return {
    start(s) {
      of = s
      ask()
    },
    answer,
    drop,
    get dropped() {
      return dropped
    },
  }
}

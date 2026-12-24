// @vitest-environment node
// The read-ahead of the record store (record-read-ahead.ts, record-store-idb.ts) on fake-indexeddb: what a walk
// through the whole stock is answered when others commit at every point of it, when a read-ahead begins and when it
// does not, how much it holds, and that it is let go. What it asks for is counted at the database, not by itself.
// More sequences: WOT_AHEAD_RUNS=<n>. One seed alone: WOT_AHEAD_SEED=<n> vitest run tests/rltp/record-read-ahead.test.ts -t "interleaved"
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb'
import { RecordStoreError, type RecordChange, type RecordScanResult, type RecordStore } from '@real-life/trust-protocol'
import { AHEAD_IDLE_MS, type RecordStoreSeams } from '../../src/adapters/rltp/record-store-idb'
import { AHEAD_BYTES, AHEAD_PAGES, IN_FLIGHT, type AheadState } from '../../src/adapters/rltp/record-read-ahead'
import { PAGE_TARGET, ROW_ALONE } from '../../src/adapters/rltp/record-pages'
import { virtualClock } from '../../src/platform/fake'
import { LOCK, stock as stockOn } from './record-store-idb.driver'

vi.setConfig({ testTimeout: 120_000 })

type Row = { key: string; value: string }
type Scan = Parameters<RecordStore['scan']>[0]
const write = (head: string, parts: Omit<Extract<RecordChange, { kind: 'write' }>, 'kind' | 'head'> = {}): RecordChange => ({ kind: 'write', head, ...parts })
const ok = async (p: ReturnType<RecordStore['commit']>): Promise<string> => {
  const r = await p
  if (!r.ok) throw new Error(`commit: ${r.reason}`)
  return r.version
}
const okRows = (r: RecordScanResult): Row[] => {
  if (!r.ok) throw new Error('scan: conflict')
  return r.rows
}
const code = (p: Promise<unknown>) => p.then(() => 'none', (e: unknown) => (e instanceof RecordStoreError ? e.code : String(e)))
const short = (rows: readonly Row[]) => `${rows.length} rows, ${rows[0]?.key} to ${rows[rows.length - 1]?.key}, values ${[...new Set(rows.map((r) => r.value[0]))].join('')}`
const key = (i: number) => `c/${String(i).padStart(5, '0')}`
const CONFLICT = { ok: false, reason: 'conflict' }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** waits by the clock until `f` holds */
const until = async (what: string, f: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms
  while (!f()) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`)
    await sleep(1)
  }
}

// --- what is asked of the database ------------------------------------------------------------------
/** page records handed out by getAll, and what they count by their records; every connection of the test */
const read = { pages: 0, bytes: 0 }
const realGetAll = IDBObjectStore.prototype.getAll
IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore['getAll']>) {
  const r = realGetAll.apply(this, a as never) as unknown as IDBRequest<unknown[]>
  r.addEventListener('success', () => {
    for (const x of r.result) {
      const size = (x as { size?: unknown }).size
      if (typeof size !== 'number') continue
      read.pages++
      read.bytes += size
    }
  })
  return r
} as never
afterAll(() => {
  IDBObjectStore.prototype.getAll = realGetAll
})
beforeEach(() => {
  read.pages = read.bytes = 0
})

const NOTHING = { arrived: 0, opened: 0, inFlight: 0, bytes: 0, reading: false }
/** a stock with these rows, a connection whose read-ahead is watched, and another one */
const setup = async (rows: readonly Row[], seams: RecordStoreSeams = {}) => {
  const s = await stockOn(new IDBFactory() as never, IDBKeyRange as never)
  const b = s.connect()
  let v: string | null = null
  for (let i = 0; i < rows.length || v === null; ) {
    const put: Row[] = []
    for (let bytes = 0; i < rows.length && put.length < 1900 && bytes + rows[i]!.value.length < 3_900_000; i++) {
      put.push(rows[i]!)
      bytes += rows[i]!.value.length + 10
    }
    v = await ok(b.commit(v, v === null ? { kind: 'create', head: 'h', lock: LOCK, put } : write('h', { put })))
  }
  const states: AheadState[] = []
  // time passes only where a test lets it
  const clock = virtualClock(1_000_000, 'UTC')
  const a = s.connect(
    {
      ...s.seams,
      ...seams,
      ahead: (x) => {
        states.push(x)
        seams.ahead?.(x)
      },
    },
    clock,
  )
  const now = () => states[states.length - 1]
  const pages = (await s.pages()).length
  read.pages = read.bytes = 0
  return { s, a, b, v, states, now, pages, clock }
}
const rowsOf = (n: number, size = 1000, c = 'x'): Row[] => Array.from({ length: n }, (_, i) => ({ key: key(i), value: c.repeat(size) }))
const LIMIT = 100
const all: Scan = { from: 'c/', to: 'c0', limit: LIMIT }
/** the scans of a walk through everything, one at a time */
const walker = (a: RecordStore, v: string | undefined, range: Scan = all) => {
  let after: string | undefined
  return async () => {
    const r = await a.scan(after === undefined ? range : { ...range, after }, v)
    if (r.ok && r.rows.length > 0) after = r.rows[r.rows.length - 1]!.key
    return r
  }
}
const load = async (a: RecordStore, v: string | undefined, range: Scan = all, pause = 0): Promise<Row[]> => {
  const next = walker(a, v, range)
  const out: Row[] = []
  for (;;) {
    const r = await next()
    out.push(...okRows(r))
    if (!(r as { more: boolean }).more) return out
    if (pause > 0) await sleep(pause)
  }
}
const same = (got: readonly Row[], want: readonly Row[]) => {
  expect(short(got)).toBe(short(want))
  expect(got.every((r, i) => r.key === want[i]!.key && r.value === want[i]!.value)).toBe(true)
}

describe('a full load', () => {
  it('is answered from one read-ahead: every page once but those of the first scan and the page a scan ends in, all rows right, nothing held at the end', async () => {
    const rows = rowsOf(2000)
    const x = await setup(rows)
    same(await load(x.a, x.v), rows)
    expect(x.pages).toBeGreaterThan(140)
    // the first scan's own chunk of pages, then each page once
    expect(read.pages).toBeLessThanOrEqual(x.pages + 32)
    expect(Math.max(...x.states.map((s) => s.opened))).toBeGreaterThan(8)
    expect(x.now()).toEqual(NOTHING)
  })

  it('reads no page outside the range asked for', async () => {
    const x = await setup([...rowsOf(1000), ...rowsOf(3000).map((r) => ({ key: `d${r.key}`, value: r.value }))])
    expect((await load(x.a, x.v)).length).toBe(1000)
    expect(x.states.length).toBeGreaterThan(0)
    expect(read.pages).toBeLessThan(1000 / 14 + 40)
  })

  it('a stock of more pages than one stretch lists: the load goes on in a new one, every row right', async () => {
    const rows = rowsOf(AHEAD_PAGES + 300, ROW_ALONE + 1)
    const x = await setup(rows)
    expect(x.pages).toBeGreaterThan(AHEAD_PAGES)
    same(await load(x.a, x.v, { ...all, limit: 500 }), rows)
  })

  it('two calls that go on from the same answer at once: both right, one read-ahead', async () => {
    const rows = rowsOf(1000)
    const x = await setup(rows)
    const first = okRows(await x.a.scan(all, x.v))
    const on = { ...all, after: first[LIMIT - 1]!.key }
    const [p, q] = await Promise.all([x.a.scan(on, x.v), x.a.scan(on, x.v)])
    same(okRows(p), rows.slice(LIMIT, 2 * LIMIT))
    same(okRows(q), rows.slice(LIMIT, 2 * LIMIT))
  })
})

describe('another connection commits', () => {
  const rows = rowsOf(1200)
  /** every row another value, a row gone, a row more: any row of it in an answer is seen */
  const foreign = write('h2', { put: rowsOf(1200, 1000, 'N').slice(1), del: [key(0)], add: [{ key: `${key(1199)}/x`, value: 'N' }] })
  const third = rows.slice(2 * LIMIT, 3 * LIMIT)
  const second = rows.slice(LIMIT, 2 * LIMIT)

  it('before the read-ahead starts (between the first and the second scan): the second scan conflicts', async () => {
    const x = await setup(rows)
    const next = walker(x.a, x.v)
    same(okRows(await next()), rows.slice(0, LIMIT))
    await ok(x.b.commit(x.v, foreign))
    expect(await next()).toEqual(CONFLICT)
    expect(x.now()?.bytes ?? 0).toBe(0)
  })

  it('after the second scan was called, before its transaction: it conflicts', async () => {
    const x = await setup(rows)
    const next = walker(x.a, x.v)
    await next()
    const hold = x.s.driver.hold!('read')
    const p = next()
    await hold.reached
    await ok(x.s.connect({}).commit(x.v, foreign))
    hold.release()
    expect(await p).toEqual(CONFLICT)
  })

  it('while it runs: the scan under way answers the old stock whole, the next one, called after the commit ended, conflicts', async () => {
    let commit: Promise<string> | null = null
    const x = await setup(rows, {
      ahead: (s) => {
        if (s.inFlight > 0 && commit === null) commit = ok(x.b.commit(x.v, foreign))
      },
    })
    const next = walker(x.a, x.v)
    await next()
    same(okRows(await next()), second)
    const v2 = await commit!
    expect(await next()).toEqual(CONFLICT)
    expect(x.now()).toEqual(NOTHING)
    // from the start under the new token: the new stock, whole
    const got = await load(x.a, v2)
    expect([got.length, got.every((r) => r.value[0] === 'N')]).toEqual([1200, true])
  })

  it('after its transaction ended, everything read and open, between two scans: the next scan conflicts though every row of its answer is held', async () => {
    const x = await setup(rows)
    const next = walker(x.a, x.v)
    await next()
    same(okRows(await next()), second)
    await until('everything read and open', () => !x.now()!.reading && x.now()!.inFlight === 0 && x.now()!.opened === x.now()!.arrived)
    expect(x.now()!.opened).toBeGreaterThan(50)
    await ok(x.b.commit(x.v, foreign))
    expect(await next()).toEqual(CONFLICT)
    expect(x.now()).toEqual(NOTHING)
  })

  it('after a later scan was called, before its check: it conflicts; after its check: it answers the old stock whole', async () => {
    const x = await setup(rows)
    const next = walker(x.a, x.v)
    await next()
    await next()
    const hold = x.s.driver.hold!('read')
    const p = next()
    await hold.reached
    await ok(x.s.connect({}).commit(x.v, foreign))
    hold.release()
    expect(await p).toEqual(CONFLICT)

    const y = await setup(rows)
    const on = walker(y.a, y.v)
    await on()
    await on()
    const q = on()
    // the scan's check was asked for before this commit's transaction
    const c = ok(y.b.commit(y.v, foreign))
    same(okRows(await q), third)
    await c
    expect(await on()).toEqual(CONFLICT)
  })

  it('at any moment of a load: every scan answers the old stock whole or conflicts, and conflicts once the commit has ended before it was called', async () => {
    let [during, between] = [0, 0]
    for (let at = 0; at < 60; at++) {
      const x = await setup(rows.slice(0, 600))
      const next = walker(x.a, x.v)
      const seen = { ended: false }
      const commit = (async () => {
        for (let i = 0; i < at; i++) await new Promise((r) => setImmediate(r))
        // small, so that it ends within the load; a row of every scan's answer, so that each would show it
        await ok(x.b.commit(x.v, write('h2', { put: rowsOf(600, 1000, 'N').filter((_, i) => i % LIMIT === 50) })))
        seen.ended = true
      })()
      for (let k = 0; ; k++) {
        for (let i = 0; i < (at % 3) * 50; i++) await new Promise((r) => setImmediate(r))
        const before = seen.ended
        const r = await next()
        if (r.ok) {
          expect(before, `commit at ${at}, scan ${k} called after it ended`).toBe(false)
          same(r.rows, rows.slice(k * LIMIT, (k + 1) * LIMIT))
          expect(r.more).toBe(k < 5)
          if (!r.more) break
        } else {
          if (before) between++
          else during++
          break
        }
      }
      await commit
    }
    // the commit ended while a scan was under way, and between two of them
    expect(Math.min(during, between), `${during} during, ${between} between`).toBeGreaterThan(5)
  })

  it('an old-port write while the rows of a prepared move are read back: the next scan conflicts', async () => {
    const s = await stockOn(new IDBFactory() as never, IDBKeyRange as never)
    const old = s.oldPort()
    const o = await old.commit(null, { codec: 1 } as never)
    if (!o.ok) throw new Error('old port')
    const states: AheadState[] = []
    const a = s.connect({ ahead: (x) => void states.push(x) })
    const h = (await a.readHead()) as { version: string }
    const v = await ok(a.commit(h.version, { kind: 'stage', progress: 'p', put: rows }))
    const next = walker(a, v, { from: '-', limit: LIMIT })
    await next()
    same(okRows(await next()), second)
    expect(states.length).toBeGreaterThan(0)
    expect((await old.commit(o.version, { codec: 1, contacts: ['x'] } as never)).ok).toBe(true)
    expect(await next()).toEqual(CONFLICT)
    old.close()
  })
})

describe('when a read-ahead begins', () => {
  it('not for short scans that go on, bounded or not, nor for gets: only the pages asked for are read', async () => {
    const x = await setup(rowsOf(4000))
    for (const range of [{ from: 'c/', limit: 32 }, { from: key(100), to: key(220), limit: 10 }]) {
      const next = walker(x.a, x.v, range)
      for (let i = 0; i < 6; i++) {
        await next()
        await x.a.get([key(i * 300), key(7)], x.v)
      }
    }
    expect(x.states).toEqual([])
    expect(read.pages).toBeLessThan(12 * 10)
    expect(x.pages).toBeGreaterThan(280)
  })

  it('not for the first scan of everything, however often: a loop that clears the front and commits reads only its own pages', async () => {
    const x = await setup([])
    let v = x.v
    for (let i = 0; i < 4; i++) v = await ok(x.b.commit(v, write('h', { put: rowsOf(4000).slice(i * 1000, (i + 1) * 1000) })))
    const pages = (await x.s.pages()).length
    read.pages = 0
    let scans = 0
    let largest = 0
    for (;;) {
      const before = read.pages
      const r = await x.a.scan({ from: '-', limit: LIMIT }, v)
      await sleep(5)
      largest = Math.max(largest, read.pages - before)
      scans++
      v = await ok(x.a.commit(v, write('h', { del: okRows(r).map((y) => y.key) })))
      if (r.ok && !r.more) break
    }
    expect(scans).toBe(40)
    expect(pages).toBeGreaterThan(280)
    // what a scan of its own reads: at most two chunks of sixteen pages
    expect(largest).toBeLessThanOrEqual(32)
    expect(x.states).toEqual([])
  })

  it('not for scans without a version, nor for one that does not go on where the last one ended', async () => {
    const x = await setup(rowsOf(2000))
    const next = walker(x.a, undefined)
    for (let i = 0; i < 4; i++) await next()
    expect(x.states).toEqual([])
    await x.a.scan(all, x.v)
    await x.a.scan({ ...all, after: key(LIMIT) }, x.v)
    await x.a.scan(all, x.v)
    await x.a.scan({ ...all, to: 'c/9', after: key(LIMIT - 1) }, x.v)
    await x.a.scan(all, x.v)
    await x.a.scan({ ...all, from: 'b', after: key(LIMIT - 1) }, x.v)
    expect(x.states).toEqual([])
    // and it does for the second scan of a walk
    await x.a.scan(all, x.v)
    await x.a.scan({ ...all, after: key(LIMIT - 1) }, x.v)
    expect(x.states.length).toBeGreaterThan(0)
  })
})

describe('what a read-ahead holds', () => {
  const measured = async (rows: Row[], pause: number, limit = LIMIT) => {
    const x = await setup(rows)
    const next = walker(x.a, x.v, { ...all, limit })
    const got: Row[] = []
    for (;;) {
      const r = await next()
      got.push(...okRows(r))
      if (!(r as { more: boolean }).more) break
      if (pause > 0) await sleep(pause)
    }
    same(got, rows)
    return { x, said: Math.max(...x.states.map((s) => s.bytes)), flight: Math.max(...x.states.map((s) => s.inFlight)) }
  }

  it('a slow consumer of a stock five times the bound: never more than 8 MiB, the answers right', async () => {
    const rows = rowsOf(3300, 13_000)
    expect(rows.length * 13_000).toBeGreaterThan(5 * AHEAD_BYTES)
    // a pause long enough for whatever is asked for to arrive
    const m = await measured(rows, 60)
    expect(m.said).toBeLessThanOrEqual(AHEAD_BYTES)
    expect(m.said).toBeGreaterThan(AHEAD_BYTES / 2)
    expect(m.flight).toBeLessThanOrEqual(IN_FLIGHT)
    expect(m.x.now()).toEqual(NOTHING)
  })

  it('from outside, after the second scan and a long pause: the database handed out no more than the bound and what was taken', async () => {
    const x = await setup(rowsOf(3300, 13_000))
    const next = walker(x.a, x.v)
    await next()
    const own = read.bytes
    await next()
    await sleep(500)
    const handed = read.bytes - own
    expect(handed).toBeLessThanOrEqual(AHEAD_BYTES + (LIMIT + 1) * 13_100)
    expect(handed).toBeGreaterThan(AHEAD_BYTES / 2)
    expect(x.now()!.reading).toBe(false)
  })

  it('rows of 250 KiB: at most the pages in flight go over the bound', async () => {
    const m = await measured(rowsOf(150, 256_000), 100, 33)
    expect(m.said).toBeLessThanOrEqual(AHEAD_BYTES + IN_FLIGHT * (256 * 1024 + 256 - PAGE_TARGET))
    expect(m.flight).toBeLessThanOrEqual(IN_FLIGHT)
  })

  it('pages a scan has taken are let go', async () => {
    const x = await setup(rowsOf(1000))
    const next = walker(x.a, x.v)
    await next()
    await next()
    await until('all read', () => !x.now()!.reading)
    const before = x.now()!
    await next()
    expect(before.bytes - x.now()!.bytes).toBeGreaterThan((LIMIT - 20) * 1000)
    expect(before.arrived - x.now()!.arrived).toBeGreaterThanOrEqual(6)
  })
})

describe('a read-ahead is let go', () => {
  /** a load with its read-ahead under way, two scans in */
  const underWay = async (rows = rowsOf(1500)) => {
    const x = await setup(rows)
    const next = walker(x.a, x.v)
    await next()
    await next()
    expect(x.now()!.arrived + x.now()!.inFlight).toBeGreaterThan(20)
    return { ...x, next, rows }
  }
  /** nothing held, and the database hands out nothing more for it */
  const gone = async (x: Awaited<ReturnType<typeof underWay>>) => {
    expect(x.now()).toEqual(NOTHING)
    await sleep(1)
    const { pages } = read
    await sleep(60)
    expect(read.pages).toBe(pages)
  }

  it('no further scan: its transaction ends without one, a commit of another connection goes through, and after two seconds nothing is held', async () => {
    const x = await underWay(rowsOf(2500, 13_000))
    // the stock is larger than what may be held: the transaction could not read it to its end
    await until('its transaction ended', () => !x.now()!.reading)
    expect(x.now()!.bytes).toBeGreaterThan(0)
    const t = Date.now()
    await ok(x.b.commit(x.v, write('h2')))
    expect(Date.now() - t).toBeLessThan(1000)
    x.clock.advance(AHEAD_IDLE_MS - 1)
    expect(x.now()!.bytes).toBeGreaterThan(0)
    x.clock.advance(1)
    await gone(x)
    expect(await x.next()).toEqual(CONFLICT)
  })

  it('a pause longer than two seconds: the load goes on and is right', async () => {
    const x = await underWay()
    x.clock.advance(AHEAD_IDLE_MS)
    expect(x.now()).toEqual(NOTHING)
    same(okRows(await x.next()), x.rows.slice(2 * LIMIT, 3 * LIMIT))
    same(okRows(await x.next()), x.rows.slice(3 * LIMIT, 4 * LIMIT))
  })

  it('the two seconds begin anew with every scan, and a load that ended leaves no timer', async () => {
    const x = await underWay()
    for (let i = 2; i < 14; i++) {
      x.clock.advance(AHEAD_IDLE_MS - 1)
      expect(x.now()!.bytes).toBeGreaterThan(0)
      same(okRows(await x.next()), x.rows.slice(i * LIMIT, (i + 1) * LIMIT))
    }
    x.clock.advance(AHEAD_IDLE_MS - 1)
    await x.next()
    const n = x.states.length
    x.clock.advance(10 * AHEAD_IDLE_MS)
    expect(x.states.length).toBe(n)
  })

  const jumps: Array<[string, Scan]> = [
    ['from the start again', all],
    ['after another key', { ...all, after: key(700) }],
    ['to another end', { ...all, after: key(2 * LIMIT - 1), to: 'c/5' }],
    ['from another begin', { ...all, after: key(2 * LIMIT - 1), from: 'b' }],
    ['a short scan', { ...all, after: key(2 * LIMIT - 1), limit: 5 }],
  ]
  it.each(jumps)('a scan that jumps (%s): let go as it is called, the answer right', async (_what, range) => {
    const x = await underWay()
    const p = x.a.scan(range, x.v)
    expect(x.now()).toEqual(NOTHING)
    const want = x.rows.filter((r) => r.key >= range.from && (range.after === undefined || r.key > range.after) && r.key < range.to!)
    same(okRows(await p), want.slice(0, range.limit))
    expect(x.now()).toEqual(NOTHING)
  })
  it('a scan under another token, and one under none: let go', async () => {
    for (const v of ['another', undefined]) {
      const x = await underWay()
      const p = x.a.scan({ ...all, after: key(2 * LIMIT - 1) }, v)
      expect(x.now()).toEqual(NOTHING)
      expect((await p).ok).toBe(v === undefined)
      await gone(x)
    }
  })

  it('an own commit: let go before anything else happens, also by a commit that conflicts; no scan after it is answered from it', async () => {
    for (const stale of [false, true]) {
      const x = await underWay()
      const p = x.a.commit(stale ? 'another' : x.v, write('h2', { put: rowsOf(1500, 1000, 'N') }))
      expect(x.now()).toEqual(NOTHING)
      const r = await p
      expect(r.ok).toBe(!stale)
      await gone(x)
      const on = await x.next()
      if (stale) same(okRows(on), x.rows.slice(2 * LIMIT, 3 * LIMIT))
      else {
        expect(on).toEqual(CONFLICT)
        expect((await load(x.a, r.ok ? r.version : '')).every((y) => y.value[0] === 'N')).toBe(true)
      }
    }
  })
  it('an own commit while a scan waits for the read-ahead: the scan answers the old stock whole or conflicts', async () => {
    let [whole, conflicts] = [0, 0]
    for (let at = 0; at < 30; at++) {
      const x = await setup(rowsOf(600))
      const next = walker(x.a, x.v)
      await next()
      const p = next()
      for (let i = 0; i < at; i++) await new Promise((r) => setImmediate(r))
      const c = ok(x.a.commit(x.v, write('h2', { put: rowsOf(600, 1000, 'N') })))
      const r = await p
      if (r.ok) {
        whole++
        same(r.rows, rowsOf(600).slice(LIMIT, 2 * LIMIT))
      } else conflicts++
      await c
      expect(x.now() ?? NOTHING).toEqual(NOTHING)
      expect(await next()).toEqual(CONFLICT)
    }
    expect(whole + conflicts).toBe(30)
  })

  it('an own commit called with a scan whose pages are all open: the scan answers the old stock whole or conflicts, and never fails', async () => {
    const x = await underWay()
    await until('all open', () => !x.now()!.reading && x.now()!.opened === x.now()!.arrived)
    const p = x.next()
    const c = ok(x.a.commit(x.v, write('h2', { put: rowsOf(1500, 1000, 'N') })))
    expect(x.now()).toEqual(NOTHING)
    const r = await p
    if (r.ok) same(r.rows, x.rows.slice(2 * LIMIT, 3 * LIMIT))
    else expect(r).toEqual(CONFLICT)
    await c
    expect(x.now()).toEqual(NOTHING)
  })
  it('a walk that begins while an own commit is prepared: its read-ahead is let go when the commit ends', async () => {
    const x = await setup(rowsOf(1500))
    const hold = x.s.driver.hold!('commit')
    const c = ok(x.a.commit(x.v, write('h2', { put: rowsOf(1500, 1000, 'N').slice(0, 5) })))
    await hold.reached
    const next = walker(x.a, x.v)
    await next()
    await next()
    expect(x.now()!.bytes).toBeGreaterThan(0)
    hold.release()
    await c
    // not after the two seconds, and not at the next scan: now
    expect(x.now()).toEqual(NOTHING)
    expect(await next()).toEqual(CONFLICT)
  })
  it('a scan under way while an own commit begins and ends: no walk goes on from its answer, at the same token too', async () => {
    const x = await setup(rowsOf(1500))
    const next = walker(x.a, x.v)
    const hold = x.s.driver.hold!('read')
    const p = next()
    await hold.reached
    // the commit conflicts: the token, and with it the scan's own, stays
    expect(await x.a.commit('another', write('h2'))).toEqual(CONFLICT)
    hold.release()
    same(okRows(await p), rowsOf(LIMIT))
    const n = x.states.length
    same(okRows(await next()), rowsOf(2 * LIMIT).slice(LIMIT))
    expect(x.states.length, 'a read-ahead began').toBe(n)
    // the scan after it walks again
    await next()
    expect(x.states.length).toBeGreaterThan(n)
  })
  it('another scan under way while a walk goes on: the read-ahead stays the walk\'s, and is let go with it', async () => {
    const x = await underWay()
    const p = x.next()
    const hold = x.s.driver.hold!('read')
    // called after the walk's scan and answered after it: it must not put itself in the walk's place
    const other = x.a.scan(all, x.v)
    await hold.reached
    same(okRows(await p), x.rows.slice(2 * LIMIT, 3 * LIMIT))
    hold.release()
    same(okRows(await other), x.rows.slice(0, LIMIT))
    const { pages } = read
    same(okRows(await x.next()), x.rows.slice(3 * LIMIT, 4 * LIMIT))
    expect(x.now()!.bytes).toBeGreaterThan(0)
    // from what is held: no scan of its own
    expect(read.pages - pages).toBeLessThan(5)
    x.clock.advance(AHEAD_IDLE_MS)
    expect(x.now()).toEqual(NOTHING)
  })

  it('an error of a scan: reported once, let go, the next scan right', async () => {
    const x = await underWay()
    x.s.driver.failRead!()
    expect(await code(x.next())).toBe('failed')
    await gone(x)
    same(okRows(await x.next()), x.rows.slice(2 * LIMIT, 3 * LIMIT))
  })
  it('an error of the scan that starts it: reported, nothing held, the next scan right', async () => {
    const x = await setup(rowsOf(1500))
    const next = walker(x.a, x.v)
    await next()
    x.s.driver.failRead!()
    expect(await code(next())).toBe('failed')
    expect(x.now() ?? NOTHING).toEqual(NOTHING)
    same(okRows(await next()), rowsOf(1500).slice(LIMIT, 2 * LIMIT))
  })

  it('a page that does not open, far ahead: the scans before it answer, the one that needs it says damaged, as without a read-ahead', async () => {
    const x = await setup(rowsOf(1500))
    const low = (await x.s.pages())[60]!.low
    const at = Number(low.slice(2))
    const rec = (await x.s.raw((os) => os.get(['p', low]))) as { blob: { iv: Uint8Array; ct: Uint8Array } }
    const ct = new Uint8Array(rec.blob.ct)
    ct[5]! ^= 1
    await x.s.raw((os) => void os.put({ ...rec, blob: { ...rec.blob, ct } }, ['p', low]))
    const walk = async (v: string | undefined) => {
      const next = walker(x.a, v)
      let n = 0
      for (;;) {
        const r = await next().catch((e: unknown) => e as RecordStoreError)
        if (r instanceof RecordStoreError) return `${r.code} after ${n}: ${r.message}`
        n += okRows(r).length
      }
    }
    const got = await walk(x.v)
    expect(got).toBe(await walk(undefined))
    expect(got).toContain(`the page at '${low}' does not open`)
    expect(got).toContain(`damaged after ${Math.floor(at / LIMIT) * LIMIT}:`)
    expect(x.now()).toEqual(NOTHING)
  })
  it('a page missing, far ahead: damaged at the scan that would skip it', async () => {
    const x = await setup(rowsOf(1500))
    const low = (await x.s.pages())[60]!.low
    await x.s.raw((os) => void os.delete(['p', low]))
    expect(await code(load(x.a, x.v))).toBe('damaged')
    expect(x.states.length).toBeGreaterThan(0)
    expect(x.now()).toEqual(NOTHING)
  })

  it('close: let go, also under a scan that waits for it; every later call fails', async () => {
    const x = await underWay()
    x.a.close()
    await gone(x)
    expect(await code(x.next())).toBe('failed')
    const y = await setup(rowsOf(1500), { ahead: (s) => void (s.inFlight > 0 && y.a.close()) })
    const next = walker(y.a, y.v)
    await next()
    const p = next()
    expect(await code(p)).toBe('failed')
    expect(y.now()).toEqual(NOTHING)
    await ok(y.b.commit(y.v, write('h2')))
  })
})

describe('against a plain map', () => {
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
  const seen = { ahead: 0, plain: 0, conflicts: 0, whole: 0 }

  /** loads with and without read-ahead on two connections, commits, gets and jumps, one step after another */
  const sequence = async (seed: number) => {
    const rnd = random(seed)
    const int = (n: number) => Math.floor(rnd() * n)
    const pick = <T,>(xs: readonly T[]): T => xs[int(xs.length)]!
    const n = pick([40, 300, 900])
    const size = () => pick([() => int(100), () => 500 + int(1500), () => 3000 + int(1500), () => 5000 + int(20_000)])()
    const model = new Map(Array.from({ length: n }, (_, i) => [key(i * 10), String(int(10)).repeat(size())]))
    let reads = 0
    const x = await setup([...model].map(([k, value]) => ({ key: k, value })), { ahead: () => void reads++ })
    let v = x.v
    const conns = [x.a, x.b]
    interface Load { c: RecordStore; v: string; versioned: boolean; range: Scan; after: string | undefined; whole: boolean }
    let loads: Load[] = []
    const sorted = () => [...model].map(([k, value]) => ({ key: k, value })).sort((a, b) => (a.key < b.key ? -1 : 1))
    for (let step = 0; step < 60; step++) {
      const way = rnd()
      const where = `step ${step}`
      if (way < 0.12 || loads.length === 0) {
        const range: Scan = { ...pick([{ from: '-' }, { from: 'c/', to: 'c0' }, { from: key(int(n * 10)), to: 'c0' }]), limit: pick([7, 33, 60, 150, 500]) }
        loads.push({ c: pick(conns), v, versioned: rnd() < 0.8, range, after: undefined, whole: true })
      } else if (way < 0.17) {
        const put: Row[] = []
        const del: string[] = []
        for (const k of new Set(Array.from({ length: 1 + int(30) }, () => key(int(n * 10 + 20))))) {
          if (rnd() < 0.4) del.push(k)
          else put.push({ key: k, value: 'N'.repeat(size()) })
        }
        v = await ok(pick(conns).commit(v, write(`h${step}`, { put, del })))
        for (const r of put) model.set(r.key, r.value)
        for (const k of del) model.delete(k)
      } else if (way < 0.22) {
        const k = key(int(n) * 10)
        const g = await pick(conns).get([k], v)
        if (!g.ok || g.rows[0]?.value !== model.get(k)) throw new Error(`${where}: get`)
      } else {
        // a load goes on, mostly the last one: a walk is only one while nothing comes between its scans
        const l = rnd() < 0.85 ? loads[loads.length - 1]! : pick(loads)
        const before = reads
        const r = await l.c.scan(l.after === undefined ? l.range : { ...l.range, after: l.after }, l.versioned ? l.v : undefined)
        if (l.versioned && l.v !== v) {
          if (r.ok) throw new Error(`${where}: a scan under an old token answers`)
          seen.conflicts++
          loads = loads.filter((y) => y !== l)
          continue
        }
        if (!r.ok) throw new Error(`${where}: a scan at the token conflicts`)
        const want = sorted().filter((y) => y.key >= l.range.from && (l.range.to === undefined || y.key < l.range.to) && (l.after === undefined || y.key > l.after))
        const right = r.rows.length === Math.min(want.length, l.range.limit) && r.rows.every((y, i) => y.key === want[i]!.key && y.value === want[i]!.value) && r.more === want.length > r.rows.length
        if (!right) throw new Error(`${where}: got ${short(r.rows)}, more ${r.more}, want ${short(want.slice(0, l.range.limit))} of ${want.length}`)
        if (reads > before) seen.ahead++
        else seen.plain++
        if (r.more) l.after = r.rows[r.rows.length - 1]!.key
        else {
          seen.whole++
          loads = loads.filter((y) => y !== l)
        }
      }
    }
    for (const c of conns) c.close()
  }

  it('interleaved full loads with and without read-ahead, commits, gets and jumps: every answer is the map\'s at its token', { timeout: 600_000 }, async () => {
    const one = process.env.WOT_AHEAD_SEED
    const seeds = one !== undefined ? [Number(one)] : Array.from({ length: Number(process.env.WOT_AHEAD_RUNS ?? 80) }, (_, i) => i + 1)
    for (const seed of seeds) {
      try {
        await sequence(seed)
      } catch (e) {
        throw new Error(`WOT_AHEAD_SEED=${seed}: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
      }
    }
    if (one === undefined) for (const [what, k] of Object.entries(seen)) expect(k, `${what}: ${JSON.stringify(seen)}`).toBeGreaterThan(30)
  })
})

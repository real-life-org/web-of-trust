// The page of the browser run of record-store-idb.ts (record-store-idb.browser.ts bundles it): the
// library's contract suite against the adapter on the browser's own IndexedDB, and a smoke of what
// fake-indexeddb cannot show (real transaction lifetimes, durability, sizes, timings, other tabs).
import { recordStoreContract } from '@real-life/trust-protocol/testing'
import type { RecordChange, RecordCommitResult } from '@real-life/trust-protocol'
import { checkPages, LOCK, realClock, stock, strictAssert } from '../../tests/rltp/record-store-idb.driver'
import { overlapping } from '../../tests/harness/holder-rows-recovery.driver'
import { idbRecordStore } from '../../src/adapters/rltp/record-store-idb'
import { AHEAD_BYTES, type AheadState } from '../../src/adapters/rltp/record-read-ahead'
import { createSealer } from '../../src/adapters/rltp/sealed'

interface CaseResult {
  name: string
  ok: boolean
  skipped: string | null
  error: string | null
  ms: number
}

async function runContract(): Promise<CaseResult[]> {
  const cases: Array<[string, (t?: { skip?: (m?: string) => void }) => Promise<void>]> = []
  recordStoreContract(async () => (await stock(indexedDB, IDBKeyRange)).driver, {
    test: (name, fn) => void cases.push([name, fn]),
    assert: strictAssert,
  })
  const out: CaseResult[] = []
  for (const [name, fn] of cases) {
    let skipped: string | null = null
    const t0 = performance.now()
    try {
      await fn({ skip: (m) => (skipped = m ?? '') })
      out.push({ name, ok: true, skipped, error: null, ms: Math.round(performance.now() - t0) })
    } catch (e) {
      out.push({ name, ok: false, skipped, error: String(e).slice(0, 600), ms: Math.round(performance.now() - t0) })
    }
  }
  return out
}

// --- the pages under the port -----------------------------------------------------------------------
const cKey = (i: number) => `c/${String(i).padStart(4, '0')}`
/** 1,600 rows of 1,000 characters; `rounds` times a fourteenth of them grown to 5,000 and shrunk back: the number
 *  of pages after each round, the page rules held, and every row read back */
async function pagesStress(rounds: number) {
  const s = await stock(indexedDB, IDBKeyRange)
  const a = s.connect()
  const put = (is: number[], n: number) => is.map((i) => ({ key: cKey(i), value: String(i % 10).repeat(n) }))
  const all = Array.from({ length: 1600 }, (_, i) => i)
  let v = unwrap(await a.commit(null, { kind: 'create', head: 'h', lock: LOCK, put: put(all, 1000) }))
  const counts = [(await s.pages()).length]
  for (let r = 0; r < rounds; r++) {
    for (const n of [5000, 1000]) v = unwrap(await a.commit(v, { kind: 'write', head: 'h', put: put(all.filter((i) => i % 14 === r % 14), n) }))
    counts.push((await s.pages()).length)
  }
  checkPages(await s.pages())
  let rows = 0
  for (const i of [0, 500, 1000, 1500]) {
    const r = await a.scan({ from: cKey(i), limit: 500 }, v)
    if (r.ok) rows += r.rows.filter((x, k) => x.key === cKey(i + k) && x.value === String((i + k) % 10).repeat(1000)).length
  }
  return { counts, rows }
}
/** a commit that splits, merges and appends, aborted before every write, after the last, and once every write was
 *  accepted: how it ended, and whether the database is what it was, record by record */
async function pagesAbort() {
  const out: { at: number; error: string; unchanged: boolean; rows: number }[] = []
  let writes = Infinity
  for (let n = 0; n <= writes + 1; n++) {
    const s = await stock(indexedDB, IDBKeyRange)
    const v = unwrap(await s.connect().commit(null, { kind: 'create', head: 'h0', lock: LOCK, put: Array.from({ length: 1600 }, (_, i) => ({ key: cKey(i), value: 'x'.repeat(1000) })) }))
    const before = await s.dump()
    const a = s.connect({
      atWrite: (at) => {
        if (at.last) writes = at.writes
        if (at.writes === n) {
          at.tx.abort()
          return true
        }
        if (at.last) at.os.count().onsuccess = () => at.tx.abort()
      },
    })
    const change: RecordChange = { kind: 'write', head: 'h1', put: [{ key: cKey(3), value: 'y'.repeat(5000) }], add: [{ key: 'l/1', value: 'entry' }], del: Array.from({ length: 18 }, (_, i) => cKey(30 + i)) }
    const error = await a.commit(v, change).then(() => 'none', (e: { code?: string }) => String(e.code))
    const c = s.connect()
    let rows = 0
    for (const i of [0, 500, 1000, 1500]) {
      const r = await c.scan({ from: cKey(i), limit: 500 }, v)
      if (r.ok) rows += r.rows.filter((x) => x.value === 'x'.repeat(1000)).length
    }
    out.push({ at: n, error, unchanged: (await s.dump()) === before, rows })
  }
  return { writes, out }
}

/** a stock of three times what a read-ahead may hold, walked by a consumer that pauses, and one that does not: every
 *  row, and the most that was held */
async function aheadBound() {
  const s = await stock(indexedDB, IDBKeyRange)
  const states: AheadState[] = []
  const a = s.connect({ ahead: (x) => void states.push(x) })
  const n = 2000
  const value = (i: number) => String(i % 10).repeat(13_000)
  let v: string | null = null
  for (let i = 0; i < n; i += 250) {
    const put = Array.from({ length: 250 }, (_, k) => ({ key: cKey(i + k), value: value(i + k) }))
    v = unwrap(await a.commit(v, v === null ? { kind: 'create', head: 'h', lock: LOCK, put } : { kind: 'write', head: 'h', put }))
  }
  const out: { pause: number; right: number; bytes: number; opened: number }[] = []
  for (const pause of [0, 100]) {
    states.length = 0
    let right = 0
    let after: string | undefined
    for (let i = 0; ; ) {
      const r = await a.scan(after === undefined ? { from: 'c/', to: 'c0', limit: 100 } : { from: 'c/', to: 'c0', after, limit: 100 }, v as string)
      if (!r.ok) throw new Error('conflict')
      for (const x of r.rows) {
        if (x.key === cKey(i) && x.value === value(i)) right++
        i++
      }
      if (!r.more) break
      after = r.rows[r.rows.length - 1]!.key
      if (pause > 0) await new Promise((ok) => setTimeout(ok, pause))
    }
    out.push({ pause, right, bytes: Math.max(...states.map((x) => x.bytes)), opened: Math.max(...states.map((x) => x.opened)) })
  }
  return { n, bound: AHEAD_BYTES, out }
}

// --- smoke on one database shared by every page of the origin -----------------------------------
const NAME = 'wot-v3-holder-smoke'
const sealer = createSealer(new Uint8Array(32).fill(9))
const storeOpts = async () => ({ idb: indexedDB, keyRange: IDBKeyRange, name: NAME, sealer: await sealer, uuid: () => crypto.randomUUID(), clock: realClock })
const store = async () => idbRecordStore(await storeOpts())
const timed = async <T>(f: () => Promise<T>): Promise<{ ms: number; value: T }> => {
  const t0 = performance.now()
  const value = await f()
  return { ms: Math.round((performance.now() - t0) * 10) / 10, value }
}
const unwrap = (r: RecordCommitResult): string => {
  if (!r.ok) throw new Error(`commit: ${JSON.stringify(r)}`)
  return r.version
}
const key = (prefix: string, i: number) => `${prefix}/${String(i).padStart(6, '0')}`

/** the commit of 4 MiB in 16 rows the crash test ends */
const bigCommit = (tag: string): RecordChange => ({
  kind: 'write',
  head: `h-crash-${tag}`,
  put: Array.from({ length: 16 }, (_, i) => ({ key: `crash/${tag}/${String(i).padStart(2, '0')}`, value: 'z'.repeat(256 * 1024 - 64) })),
})

const smoke = {
  async create() {
    const s = await store()
    return timed(async () => unwrap(await s.commit(null, { kind: 'create', head: 'h0', lock: LOCK })))
  },
  async head() {
    const s = await store()
    const h = await s.readHead()
    return h.kind === 'records' ? { kind: h.kind, version: h.version, head: h.head } : { kind: h.kind }
  },
  /** `commits` commits of `rows` rows of `bytes` each (2,000 rows a commit at most, head included) */
  async writePages(token: string, prefix: string, commits: number, rows: number, bytes: number) {
    const s = await store()
    const times: number[] = []
    let v = token
    for (let c = 0; c < commits; c++) {
      const add = Array.from({ length: rows }, (_, i) => ({ key: key(prefix, c * rows + i), value: 'x'.repeat(bytes) }))
      const t = await timed(async () => unwrap(await s.commit(v, { kind: 'write', head: `h-${prefix}-${c}`, add })))
      times.push(t.ms)
      v = t.value
    }
    return { version: v, times }
  },
  /** every row under a prefix, page by page (500 a page), with the time per page */
  async readAll(prefix: string, version?: string) {
    const s = await store()
    const pages: number[] = []
    let count = 0
    let after: string | undefined
    let last = ''
    let ordered = true
    for (;;) {
      const range = after === undefined ? { from: `${prefix}/`, to: `${prefix}0`, limit: 500 } : { from: `${prefix}/`, to: `${prefix}0`, after, limit: 500 }
      const t = await timed(() => s.scan(range, version))
      const r = t.value
      if (!r.ok) return { conflict: true, count, pages }
      pages.push(t.ms)
      for (const row of r.rows) {
        if (row.key <= last) ordered = false
        last = row.key
      }
      count += r.rows.length
      if (!r.more) break
      after = r.rows[r.rows.length - 1]!.key
    }
    return { conflict: false, count, pages, ordered }
  },
  /** `rows` rows of 1,000 characters under `prefix`, all with the value `tag`, in one commit */
  async fill(token: string, prefix: string, rows: number, tag: string) {
    const s = await store()
    return unwrap(await s.commit(token, { kind: 'write', head: `h-${tag}`, put: Array.from({ length: rows }, (_, i) => ({ key: key(prefix, i), value: tag.repeat(1000) })) }))
  },
  /** One load of everything under `prefix` at `token`, a scan after another, `pause` ms between two: per scan when it
   *  was called and answered (the clock all tabs share), and the letters its values begin with, or 'conflict'. */
  async walk(prefix: string, token: string, pause: number) {
    let ahead = 0
    const s = idbRecordStore({ idb: indexedDB, keyRange: IDBKeyRange, name: NAME, sealer: await sealer, uuid: () => crypto.randomUUID(), clock: realClock, seams: { ahead: () => void ahead++ } })
    const clock = () => performance.timeOrigin + performance.now()
    const out: { called: number; answered: number; got: string; rows: number }[] = []
    let after: string | undefined
    for (;;) {
      const called = clock()
      const r = await s.scan(after === undefined ? { from: `${prefix}/`, to: `${prefix}0`, limit: 100 } : { from: `${prefix}/`, to: `${prefix}0`, after, limit: 100 }, token)
      const answered = clock()
      out.push({ called, answered, got: r.ok ? [...new Set(r.rows.map((x) => x.value[0]))].join('') : 'conflict', rows: r.ok ? r.rows.length : 0 })
      if (!r.ok || !r.more) break
      after = r.rows[r.rows.length - 1]!.key
      if (pause > 0) await new Promise((ok) => setTimeout(ok, pause))
    }
    s.close()
    return { scans: out, ahead }
  },
  /** a small commit `delay` ms from now, and when its end was known here */
  async commitAfter(token: string, prefix: string, delay: number) {
    const s = await store()
    await new Promise((ok) => setTimeout(ok, delay))
    // a row of every answer of the load
    const version = unwrap(await s.commit(token, { kind: 'write', head: 'h-late', put: Array.from({ length: 19 }, (_, i) => ({ key: key(prefix, i * 100 + 50), value: 'B'.repeat(1000) })) }))
    return { version, ended: performance.timeOrigin + performance.now() }
  },
  async commitOn(token: string, tag: string) {
    const s = await store()
    const change: RecordChange = { kind: 'write', head: `h-${tag}`, put: [{ key: 'race/x', value: tag }], add: [{ key: `race/${tag}`, value: tag }] }
    return timed(() => s.commit(token, change))
  },
  async get(keys: string[]) {
    const s = await store()
    return s.get(keys)
  },
  /** a commit of exactly 4 MiB in 16 rows of up to 256 KiB, then read back */
  async fourMiB(token: string) {
    const s = await store()
    let rest = 4 * 1024 * 1024 - 1 - 16 * 6
    const put = Array.from({ length: 16 }, (_, i) => {
      const size = Math.min(256 * 1024, rest)
      rest -= size
      return { key: `b/${String(i).padStart(2, '0')}/`, value: String.fromCharCode(97 + i).repeat(size) }
    })
    const w = await timed(async () => unwrap(await s.commit(token, { kind: 'write', head: 'h', put })))
    const r = await timed(() => s.scan({ from: 'b/', to: 'b0', limit: 500 }, w.value))
    const ok = r.value.ok && r.value.rows.length === 16 && r.value.rows.every((x, i) => x.value === put[i]!.value)
    return { version: w.value, commitMs: w.ms, readMs: r.ms, ok }
  },
  /** how many writes the commit of `startBig` has, from one that is aborted before its end */
  async countBig(token: string, tag: string) {
    let writes = 0
    const s = idbRecordStore({ ...(await storeOpts()), seams: { atWrite: (at) => (at.last ? ((writes = at.writes), at.tx.abort(), true) : undefined) } })
    const end = await s.commit(token, bigCommit(tag)).then(() => 'written', () => 'aborted')
    s.close()
    return { writes, end }
  },
  /** A commit of 4 MiB started and not awaited: the crash test kills the page under it. `stop`: where the page stops
   *  and tells the test, before its write of that number or as soon as a transaction of it is complete. It stops in a
   *  synchronous request the test never answers: until the page is killed its thread runs nothing further, so the
   *  transaction gets no further write and cannot end. */
  async startBig(token: string, tag: string, stop: number | 'complete' | null) {
    let writes = 0
    let completed = 0
    const tell = () => {
      const x = new XMLHttpRequest()
      x.open('POST', '/stopped', false)
      x.send(JSON.stringify({ writes, completed }))
    }
    // told by the transactions themselves, not by the adapter: what it says of its commit is what is tested
    const begin = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args: Parameters<typeof begin>) {
      const tx = begin.apply(this, args)
      if (args[1] === 'readwrite')
        tx.addEventListener('complete', () => {
          completed++
          if (stop === 'complete') tell()
        })
      return tx
    }
    const s = idbRecordStore({
      ...(await storeOpts()),
      seams: {
        atWrite: (at) => {
          writes = at.writes
          if (at.writes === stop) tell()
        },
      },
    })
    ;(globalThis as { pending?: Promise<unknown> }).pending = s.commit(token, bigCommit(tag)).then(
      (r) => ((globalThis as { outcome?: unknown }).outcome = r),
      (e: unknown) => ((globalThis as { outcome?: unknown }).outcome = String(e)),
    )
    return true
  },
  /** what Chromium does with durability: the same small readwrite transaction, relaxed and strict */
  async durability(rounds: number) {
    const d = await new Promise<IDBDatabase>((ok, no) => {
      const r = indexedDB.open('wot-v3-durability-probe', 1)
      r.onupgradeneeded = () => r.result.createObjectStore('s')
      r.onsuccess = () => ok(r.result)
      r.onerror = () => no(r.error)
    })
    const one = (durability: IDBTransactionDurability) =>
      timed(
        () =>
          new Promise<void>((ok, no) => {
            const tx = d.transaction('s', 'readwrite', { durability })
            tx.objectStore('s').put('x'.repeat(1024), Math.random())
            tx.oncomplete = () => ok()
            tx.onabort = () => no(tx.error)
          }),
      )
    const out: Record<string, number[]> = { relaxed: [], strict: [], default: [] }
    for (let i = 0; i < rounds; i++) for (const k of ['relaxed', 'strict', 'default'] as const) out[k]!.push((await one(k)).ms)
    d.close()
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
    return { relaxed: median(out.relaxed!), strict: median(out.strict!), default: median(out.default!) }
  },
}

/** two openings of the harness's holder on rows that overlap in the conversion (harness/holder-rows.ts) */
async function rowsOverlap(order: Parameters<typeof overlapping>[2]) {
  return overlapping(indexedDB, IDBKeyRange, order)
}

Object.assign(globalThis, { runContract, pagesStress, pagesAbort, aheadBound, rowsOverlap, smoke })
document.title = 'ready'

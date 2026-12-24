// @vitest-environment node
// The record store over IndexedDB (record-store-idb.ts) on fake-indexeddb: the library's contract suite
// (recordStoreContract) driven from vitest, then what the suite cannot force from outside: the outcome
// of a commit from its transaction's events (every row of the table, and faults injected into real
// transactions), two connections racing on one head in every order, the coexistence with today's
// one-value store on the same database, and the seals.
import { describe, expect, it, test, vi } from 'vitest'
import { IDBFactory, IDBKeyRange, IDBObjectStore, forceCloseDatabase } from 'fake-indexeddb'
import { recordStoreContract } from '@real-life/trust-protocol/testing'
import { RecordStoreError, type RecordChange, type RecordStore } from '@real-life/trust-protocol'
import { commitOutcome, type CommitObservation, type RecordStoreSeams } from '../../src/adapters/rltp/record-store-idb'
import { LOCK, stock as stockOn, strictAssert } from './record-store-idb.driver'

const stock = (idb: IDBFactory = new IDBFactory(), name?: string) => stockOn(idb, IDBKeyRange, name)

const harness = {
  test: (name: string, fn: (t?: { skip?: (m?: string) => void }) => Promise<void>) =>
    test(name, { timeout: 120_000 }, async (ctx) => {
      await fn({ skip: (m) => ctx.skip(m) })
    }),
  assert: strictAssert,
}

describe('record store contract (fake-indexeddb)', () => {
  recordStoreContract(async () => (await stock()).driver, harness)
})

const isCode = (code: string) => (e: unknown) => e instanceof RecordStoreError && e.code === code
async function rejectsWith(p: Promise<unknown>, code: 'failed' | 'unknown' | 'damaged'): Promise<RecordStoreError> {
  let thrown: unknown = null
  await p.then(
    () => undefined,
    (e: unknown) => (thrown = e),
  )
  expect(isCode(code)(thrown), `rejects ${code}: ${String(thrown)}`).toBe(true)
  return thrown as RecordStoreError
}
const tokenOf = async (s: RecordStore) => {
  const h = await s.readHead()
  return h.kind === 'empty' ? null : h.version
}
const write = (head: string, parts: Omit<Extract<RecordChange, { kind: 'write' }>, 'kind' | 'head'> = {}): RecordChange => ({ kind: 'write', head, ...parts })
const everyKey = async (s: RecordStore) => {
  const r = await s.scan({ from: '-', limit: 500 })
  if (!r.ok) throw new Error('scan')
  return r.rows.map((x) => `${x.key}=${x.value}`)
}

describe('the outcome of a commit (commitOutcome)', () => {
  const o = (end: CommitObservation['end'], p: Partial<CommitObservation> = {}): CommitObservation => ({ end, txError: null, requestError: null, issued: p.accepted ?? 0, accepted: 0, ...p })
  it.each([
    ['complete', o('complete'), 'ok'],
    ['complete after a quota error was seen on a request (the request error was handled)', o('complete', { requestError: 'QuotaExceededError', accepted: 3 }), 'ok'],
    ['abort asked for (abort()), nothing accepted', o('abort'), 'failed'],
    ['abort asked for after accepted requests', o('abort', { accepted: 5 }), 'failed'],
    ['abort after a request error', o('abort', { txError: 'ConstraintError', requestError: 'ConstraintError', accepted: 2 }), 'failed'],
    ['abort after a request error of quota', o('abort', { txError: 'QuotaExceededError', requestError: 'QuotaExceededError', accepted: 2 }), 'failed'],
    ['abort with a quota error at commit, before any request was accepted', o('abort', { txError: 'QuotaExceededError' }), 'failed'],
    ['abort with a quota error at commit, after accepted requests', o('abort', { txError: 'QuotaExceededError', accepted: 4 }), 'unknown'],
    ['abort of another error at commit (UnknownError)', o('abort', { txError: 'UnknownError', accepted: 4 }), 'failed'],
    ['the connection closed first', o('closed', { accepted: 4 }), 'unknown'],
    ['the connection closed first, nothing accepted', o('closed'), 'unknown'],
    ['the page froze first', o('frozen', { accepted: 1 }), 'unknown'],
    ['a write threw and the transaction could not be aborted', o('lost', { accepted: 1 }), 'unknown'],
    ['the same, a write placed and not answered yet', o('lost', { issued: 1 }), 'unknown'],
    ['the transaction could not be aborted, no write placed', o('lost'), 'failed'],
    ['the connection closed, no write placed: one may still follow', o('closed', { issued: 0 }), 'unknown'],
    ['the page froze, no write placed: one may still follow', o('frozen', { issued: 0 }), 'unknown'],
  ] as const)('%s: %s', (_name, obs, want) => {
    expect(commitOutcome(obs)).toBe(want)
  })
})

describe('faults injected into real transactions', () => {
  const setup = async (seams?: RecordStoreSeams) => {
    const s = await stock()
    const b = s.connect()
    const c = await b.commit(null, { kind: 'create', head: 'h0', lock: LOCK, put: [{ key: 's/1', value: 'one' }] })
    if (!c.ok) throw new Error('create')
    return { s, a: s.connect(seams), b, v: c.version }
  }
  const unchanged = async (b: RecordStore, v: string) => {
    expect(await tokenOf(b)).toBe(v)
    expect(await everyKey(b)).toEqual(['s/1=one'])
  }

  it('a transaction that aborts after every number of writes: failed, nothing stands, the next commit succeeds', async () => {
    for (let after = 0; after <= 4; after++) {
      let abortAt = after
      const { a, b, v } = await setup({ atWrite: (at) => (abortAt >= 0 && (at.writes === abortAt || at.last) ? ((abortAt = -1), at.tx.abort(), true) : undefined) })
      await rejectsWith(a.commit(v, write('h1', { put: [{ key: 's/1', value: 'two' }], add: [{ key: 'l/1', value: 'x' }], del: ['s/0'] })), 'failed')
      await unchanged(b, v)
      expect((await a.commit(v, write('h1'))).ok).toBe(true)
    }
  })

  it('a request error (ConstraintError on one write): failed, nothing stands', async () => {
    let once = true
    const { a, b, v } = await setup({
      atWrite: (at) => {
        if (once && at.writes === 1) {
          once = false
          at.os.add('x', ['m', 'head']) // the head stands: ConstraintError
        }
      },
    })
    const e = await rejectsWith(a.commit(v, write('h1', { put: [{ key: 's/1', value: 'two' }] })), 'failed')
    expect(e.message).toContain('ConstraintError')
    await unchanged(b, v)
  })

  it('a connection that closes mid-commit: unknown; written or not, a reopened connection reads one or the other, never a part', async () => {
    for (const written of [false, true]) {
      const { s, a, b, v } = await setup({
        atWrite: (at) => {
          if (!written && at.writes === 1) {
            at.lose()
            at.tx.abort()
            return true
          }
          if (written && at.last) at.lose()
        },
      })
      await rejectsWith(a.commit(v, write('h1', { put: [{ key: 's/1', value: 'two' }], add: [{ key: 'a/att', value: '' }] })), 'unknown')
      // the store retired with its connection
      await rejectsWith(a.readHead(), 'failed')
      const c = s.connect()
      const keys = await everyKey(c)
      expect(keys).toEqual(written ? ['a/att=', 's/1=two'] : ['s/1=one'])
      expect((await tokenOf(b)) !== v).toBe(written)
    }
  })

  it('a write that throws after the transaction ended under it: unknown (the end was not seen)', async () => {
    const { a, b, v } = await setup({
      atWrite: (at) => {
        if (at.writes === 1) at.tx.abort() // the transaction ends; the next write throws, and abort() too
      },
    })
    await rejectsWith(a.commit(v, write('h1', { put: [{ key: 's/1', value: 'two' }, { key: 's/2', value: 'x' }] })), 'unknown')
    await unchanged(b, v)
  })

  it('a quota error on commit cannot be produced in fake-indexeddb: its row is held by the table, a real end only in Chromium', () => {
    expect(commitOutcome({ end: 'abort', txError: 'QuotaExceededError', requestError: null, issued: 1, accepted: 1 })).toBe('unknown')
  })

  it('the database closed by force (fake-indexeddb waits for the transaction): the commit completes, the store retires, a new connection reads it', async () => {
    const s = await stock()
    let conn: IDBDatabase | null = null
    const opener = s.idb.open.bind(s.idb)
    s.idb.open = ((nm: string, ver?: number) => {
      const r = opener(nm, ver)
      r.addEventListener('success', () => (conn = r.result))
      return r
    }) as IDBFactory['open']
    const c = await s.connect().commit(null, { kind: 'create', head: 'h0', lock: LOCK })
    if (!c.ok) throw new Error('create')
    const a = s.connect({ atWrite: (at) => void (at.last && conn && forceCloseDatabase(conn as never)) })
    const r = await a.commit(c.version, write('h1', { add: [{ key: 'k', value: 'v' }] }))
    expect(r.ok).toBe(true)
    await rejectsWith(a.get(['k']), 'failed')
    expect(await everyKey(s.connect())).toEqual(['k=v'])
  })
})

describe('durability and the end of a page', () => {
  const setup = async (seams?: RecordStoreSeams) => {
    const s = await stock()
    const c = await s.connect().commit(null, { kind: 'create', head: 'h0', lock: LOCK, put: [{ key: 's/1', value: 'one' }] })
    if (!c.ok) throw new Error('create')
    return { s, a: s.connect(seams), v: c.version }
  }
  it('every commit writes in a transaction that asks for strict durability', async () => {
    const seen: string[] = []
    const { s, a, v } = await setup({ atWrite: (at) => void seen.push(`${at.tx.mode} ${at.tx.durability}`) })
    expect((await a.commit(v, write('h1', { put: [{ key: 's/1', value: 'two' }] }))).ok).toBe(true)
    const fresh = await stock(s.idb)
    expect((await fresh.connect({ atWrite: (at) => void seen.push(`${at.tx.mode} ${at.tx.durability}`) }).commit(null, { kind: 'create', head: 'h', lock: LOCK })).ok).toBe(true)
    expect(seen.length).toBeGreaterThan(3)
    expect(new Set(seen)).toEqual(new Set(['readwrite strict']))
  })

  /** a page's document, for as long as `f` runs */
  const withDocument = async (f: (doc: EventTarget, listening: () => number) => Promise<void>) => {
    let n = 0
    const doc = new (class extends EventTarget {
      override addEventListener(...a: Parameters<EventTarget['addEventListener']>) {
        n++
        super.addEventListener(...a)
      }
      override removeEventListener(...a: Parameters<EventTarget['removeEventListener']>) {
        n--
        super.removeEventListener(...a)
      }
    })()
    vi.stubGlobal('document', doc)
    try {
      await f(doc, () => n)
    } finally {
      vi.unstubAllGlobals()
    }
  }
  it('the page freezes while a commit is in its transaction: unknown at once, whatever the transaction does after; read anew it is all or nothing', async () => {
    for (const then of ['completes', 'aborts'] as const)
      await withDocument(async (doc, listening) => {
        const { s, a, v } = await setup({
          atWrite: (at) => {
            if (!at.last) return
            doc.dispatchEvent(new Event('freeze'))
            if (then === 'aborts') at.tx.abort()
          },
        })
        expect(listening()).toBe(0)
        const e = await rejectsWith(a.commit(v, write('h1', { add: [{ key: 'a', value: 'x' }] })), 'unknown')
        expect(e.message).toContain('frozen')
        expect(listening()).toBe(0)
        expect(await everyKey(s.connect())).toEqual(then === 'completes' ? ['a=x', 's/1=one'] : ['s/1=one'])
      })
  })
  it('a freeze before a commit or after its end changes nothing, and no listener is left', async () => {
    await withDocument(async (doc, listening) => {
      const { a, v } = await setup()
      doc.dispatchEvent(new Event('freeze'))
      const r = await a.commit(v, write('h1'))
      doc.dispatchEvent(new Event('freeze'))
      expect(r.ok).toBe(true)
      expect(await a.commit(v, write('h2'))).toEqual({ ok: false, reason: 'conflict' })
      expect(listening()).toBe(0)
    })
  })

  it('a read inside the commit\'s own transaction fails and ends it before any write: failed, nothing stands, the next commit succeeds', async () => {
    for (const how of ['a request error', 'an abort of the database'] as const) {
      const { s, a, v } = await setup()
      const before = await s.dump()
      const real = IDBObjectStore.prototype.get
      let once = true
      IDBObjectStore.prototype.get = function (this: IDBObjectStore, key: IDBValidKey) {
        if (!once || this.transaction.mode !== 'readwrite') return real.call(this, key as never)
        once = false
        if (how === 'a request error') return this.add('x', 'state') as never // the lock stands: ConstraintError
        const r = real.call(this, key as never)
        queueMicrotask(() => this.transaction.abort())
        return r
      } as never
      try {
        await rejectsWith(a.commit(v, write('h1')), 'failed')
      } finally {
        IDBObjectStore.prototype.get = real
      }
      expect(once).toBe(false)
      expect(await s.dump()).toBe(before)
      expect((await a.commit(v, write('h1'))).ok).toBe(true)
    }
  })
})

describe('the database cannot be opened for a while', () => {
  /** a stock whose database refuses the next `fails` openings, each after a turn; how often it was asked */
  const refusing = async (how: 'an error event' | 'a throw' = 'an error event') => {
    const s = await stock()
    const c = await s.connect().commit(null, { kind: 'create', head: 'h0', lock: LOCK, put: [{ key: 's/1', value: 'one' }] })
    if (!c.ok) throw new Error('create')
    const real = s.idb.open.bind(s.idb)
    const at = { fails: 1, asked: 0 }
    s.idb.open = ((name: string, version?: number) => {
      at.asked++
      if (at.fails === 0) return real(name, version)
      at.fails--
      if (how === 'a throw') throw new DOMException('transient', 'UnknownError')
      const r = { error: new DOMException('transient', 'UnknownError') } as { error: DOMException; onerror?: () => void }
      setTimeout(() => r.onerror?.())
      return r
    }) as IDBFactory['open']
    return { s, v: c.version, at }
  }
  const calls: Array<[string, (a: RecordStore, v: string) => Promise<unknown>]> = [
    ['readHead', (a) => a.readHead()],
    ['get', (a, v) => a.get(['s/1'], v)],
    ['scan', (a) => a.scan({ from: '-', limit: 5 })],
    ['commit', (a, v) => a.commit(v, write('h1', { add: [{ key: 's/2', value: 'two' }] }))],
  ]
  it.each(calls)('%s fails once, every later call answers', async (name, call) => {
    for (const how of ['an error event', 'a throw'] as const) {
      const { s, v, at } = await refusing(how)
      const a = s.connect()
      await rejectsWith(call(a, v), 'failed')
      expect(at.asked).toBe(1)
      await call(a, v)
      expect(await everyKey(a)).toEqual(name === 'commit' ? ['s/1=one', 's/2=two'] : ['s/1=one'])
      expect((await a.commit((await tokenOf(a)) as string, write('h2'))).ok).toBe(true)
      expect((await a.readHead()) as { head?: string }).toMatchObject({ head: 'h2' })
      expect(at.asked).toBe(2)
    }
  })
  it('calls side by side during the failing opening: each fails once on that one opening, the next opens anew', async () => {
    const { s, v, at } = await refusing()
    const a = s.connect()
    await Promise.all(calls.map(([, call]) => rejectsWith(call(a, v), 'failed')))
    expect(at.asked).toBe(1)
    await Promise.all([a.readHead(), a.get(['s/1'], v), a.scan({ from: '-', limit: 5 })])
    expect(at.asked).toBe(2)
    expect(await everyKey(a)).toEqual(['s/1=one'])
  })
  it('closed during the failing opening: it stays closed and opens nothing again', async () => {
    const { s, at } = await refusing()
    const a = s.connect()
    const p = rejectsWith(a.readHead(), 'failed')
    while (at.asked === 0) await Promise.resolve()
    a.close()
    await p
    await rejectsWith(a.readHead(), 'failed')
    expect(at.asked).toBe(1)
  })
})

describe('two connections racing on one head', () => {
  it('in every order (turn offsets and barriers, both sides first): exactly one wins, the other conflicts and changes nothing', async () => {
    const turns = async (k: number) => {
      for (let i = 0; i < k; i++) await Promise.resolve()
    }
    const orders: Array<[string, (a: () => Promise<unknown>, b: () => Promise<unknown>) => Promise<unknown[]>]> = []
    for (let k = 0; k < 12; k++) {
      orders.push([`a, b after ${k} turns`, (a, b) => Promise.all([a(), turns(k).then(b)])])
      orders.push([`b, a after ${k} turns`, (a, b) => Promise.all([turns(k).then(a), b()])])
    }
    for (const [name, run] of orders) {
      const s = await stock()
      const a = s.connect(), b = s.connect(), reader = s.connect()
      const c = await a.commit(null, { kind: 'create', head: 'h0', lock: LOCK, put: [{ key: 's/x', value: '0' }] })
      if (!c.ok) throw new Error('create')
      const [x, y] = (await run(
        () => a.commit(c.version, write('hA', { put: [{ key: 's/x', value: 'A' }], add: [{ key: 'l/A', value: 'A' }] })),
        () => b.commit(c.version, write('hB', { put: [{ key: 's/x', value: 'B' }], add: [{ key: 'l/B', value: 'B' }] })),
      )) as Array<{ ok: boolean; reason?: string; version?: string }>
      expect([x, y].filter((r) => r?.ok).length, name).toBe(1)
      const winner = x?.ok ? 'A' : 'B'
      expect((x?.ok ? y : x)?.reason, name).toBe('conflict')
      const h = await reader.readHead()
      expect(h.kind === 'records' && h.head, name).toBe(`h${winner}`)
      expect(await everyKey(reader), name).toEqual([`l/${winner}=${winner}`, `s/x=${winner}`])
    }
  })

  it('with both commits held before their transactions and released in both orders', async () => {
    for (const first of ['a', 'b'] as const) {
      const s = await stock()
      const a = s.connect(), b = s.connect()
      const c = await a.commit(null, { kind: 'create', head: 'h0', lock: LOCK })
      if (!c.ok) throw new Error('create')
      const ha = s.driver.hold!('commit')
      const pa = a.commit(c.version, write('hA', { add: [{ key: 'l/A', value: 'A' }] }))
      await ha.reached
      const hb = s.driver.hold!('commit')
      const pb = b.commit(c.version, write('hB', { add: [{ key: 'l/B', value: 'B' }] }))
      await hb.reached
      const [one, other] = first === 'a' ? [ha, hb] : [hb, ha]
      one.release()
      await (first === 'a' ? pa : pb)
      other.release()
      const [ra, rb] = await Promise.all([pa, pb])
      expect([ra.ok, rb.ok]).toEqual(first === 'a' ? [true, false] : [false, true])
      expect(await everyKey(s.connect())).toEqual([first === 'a' ? 'l/A=A' : 'l/B=B'])
    }
  })
})

describe('beside the one-value store on the same database', () => {
  it('today\'s one value opens as legacy; the old store reads and writes while no rows exist; after activation an old reader finds the lock', async () => {
    const s = await stock()
    const old = s.oldPort()
    const o1 = await old.commit(null, { codec: 1, contacts: ['x'] } as never)
    if (!o1.ok) throw new Error('old write')
    const rs = s.connect()
    const h = await rs.readHead()
    expect(h).toEqual({ kind: 'legacy', version: expect.any(String), state: { codec: 1, contacts: ['x'] } })
    // the old store still reads and writes; the record store follows
    expect((await old.read()).state).toEqual({ codec: 1, contacts: ['x'] })
    const o2 = await old.commit(o1.version, { codec: 1, contacts: ['x', 'y'] } as never)
    expect(o2.ok).toBe(true)
    const h2 = await rs.readHead()
    expect(h2.kind === 'legacy' && h2.version !== (h as { version: string }).version && h2.state).toEqual({ codec: 1, contacts: ['x', 'y'] })
    // a move staged beside it does not touch the old value
    const m = await rs.commit((h2 as { version: string }).version, { kind: 'stage', progress: 'p1', put: [{ key: 's/1', value: 'row' }] })
    if (!m.ok) throw new Error('stage')
    expect((await old.read()).state).toEqual({ codec: 1, contacts: ['x', 'y'] })
    const act = await rs.commit(m.version, { kind: 'activate', head: 'h1', lock: LOCK })
    expect(act.ok).toBe(true)
    // an old reader (a fresh one-value store) finds the lock, under a version of its own
    const fresh = s.oldPort()
    const seen = await fresh.read()
    expect(seen.state).toEqual(JSON.parse(LOCK))
    expect(seen.version).not.toBe(o2.ok && o2.version)
    // a write the old store prepared before the switch conflicts
    expect(await old.commit(o2.ok ? o2.version : null, { codec: 1 } as never)).toEqual({ ok: false, reason: 'conflict' })
    expect(await rs.readHead()).toEqual({ kind: 'records', version: act.ok && act.version, head: 'h1' })
    old.close()
    fresh.close()
  })
})

describe('seals', () => {
  it('nothing of a row, the head or the progress is stored in the clear', async () => {
    const s = await stock()
    const a = s.connect()
    const c = await a.commit(null, { kind: 'create', head: 'secret-head', lock: LOCK, put: [{ key: 's/1', value: 'secret-row' }] })
    expect(c.ok).toBe(true)
    const all = await s.raw((os) => os.getAll())
    const text = JSON.stringify(all, (_k, v: unknown) => (v instanceof Uint8Array ? new TextDecoder().decode(v) : v))
    expect(text).not.toContain('secret')
  })

  it('a head copied into another database: damaged, nothing written over it', async () => {
    const s = await stock()
    const a = s.connect()
    const c = await a.commit(null, { kind: 'create', head: 'h', lock: LOCK, put: [{ key: 's/1', value: 'one' }, { key: 's/2', value: 'two' }] })
    if (!c.ok) throw new Error('create')
    // the head of this database in another one, beside its own lock
    const t = await stock(s.idb)
    const tc = await t.connect().commit(null, { kind: 'create', head: 'other', lock: LOCK })
    expect(tc.ok).toBe(true)
    const head = await s.raw((os) => os.get(['m', 'head']))
    await t.raw((os) => void os.put(head, ['m', 'head']))
    await rejectsWith(t.connect().readHead(), 'damaged')
    // a commit on the token of the copied head is refused as damaged, nothing is written over it
    await rejectsWith(t.connect().commit(c.version, write('h2')), 'damaged')
  })

  it('a head replaced under its own token between the commit\'s opening and its transaction: damaged, nothing written over it', async () => {
    const s = await stock()
    const a = s.connect()
    const c = await a.commit(null, { kind: 'create', head: 'h', lock: LOCK, put: [{ key: 's/1', value: 'one' }] })
    if (!c.ok) throw new Error('create')
    const hold = s.driver.hold!('commit')
    const p = a.commit(c.version, write('h2', { put: [{ key: 's/1', value: 'two' }] }))
    await hold.reached
    // the same token, another sealing (here the page's blob): no writer of this store does that
    const page = (await s.raw((os) => os.get(['p', '']))) as { blob: unknown }
    await s.raw((os) => void os.put({ layout: s.layout, version: c.version, blob: page.blob }, ['m', 'head']))
    hold.release()
    await rejectsWith(p, 'damaged')
    expect(await s.raw((os) => os.get(['p', '']))).toEqual(page)
  })

  it('a leading U+FEFF and an empty text are kept through the seal', async () => {
    const s = await stock()
    const a = s.connect()
    const c = await a.commit(null, { kind: 'create', head: '\uFEFFhead', lock: LOCK, put: [{ key: 'b', value: '\uFEFFx' }, { key: 'e', value: '' }] })
    expect(c.ok).toBe(true)
    expect(await a.get(['b', 'e'])).toEqual({ ok: true, rows: [{ key: 'b', value: '\uFEFFx' }, { key: 'e', value: '' }] })
    expect(await a.readHead()).toEqual({ kind: 'records', version: c.ok && c.version, head: '\uFEFFhead' })
  })
})


describe('a scan reads whole pages in chunks: limits and ranges across their boundaries', () => {
  const key = (i: number) => `c/${String(i).padStart(4, '0')}`
  const seed = async (n: number, value: (i: number) => string) => {
    const s = await stock()
    const b = s.connect()
    let v: string | null = null
    for (let i = 0; i < n; ) {
      const put: { key: string; value: string }[] = []
      let bytes = 0
      while (i < n && put.length < 1000 && bytes + value(i).length < 3 * 1024 * 1024) {
        put.push({ key: key(i), value: value(i) })
        bytes += value(i).length
        i++
      }
      const c = await b.commit(v, v === null ? { kind: 'create', head: 'h', lock: LOCK, put } : write('h', { put }))
      if (!c.ok) throw new Error('seed')
      v = c.version
    }
    return b
  }
  test('every limit, continued to the end, against the model', { timeout: 120_000 }, async () => {
    const n = 350
    const b = await seed(n, (i) => `v${i}`)
    for (const limit of [1, 99, 100, 101, 199, 200, 201, 349, 350, 351, 500]) {
      for (const from of [key(0), key(37), key(100)]) {
        const start = Number(from.slice(2))
        let after: string | undefined
        const got: string[] = []
        for (;;) {
          const r = await b.scan(after === undefined ? { from, limit } : { from, after, limit })
          if (!r.ok) throw new Error('scan')
          const want = Array.from({ length: n }, (_, i) => i)
            .filter((i) => i >= start && (after === undefined || key(i) > after))
            .map(key)
          expect(r.rows.map((x) => x.key)).toEqual(want.slice(0, limit))
          expect(r.more).toBe(want.length > limit)
          expect(r.rows.every((x) => x.value === `v${Number(x.key.slice(2))}`)).toBe(true)
          got.push(...r.rows.map((x) => x.key))
          if (!r.more) break
          after = r.rows[r.rows.length - 1]!.key
        }
        expect(got.length).toBe(n - start)
      }
    }
    // a range with `to` that ends inside a chunk
    const r = await b.scan({ from: key(50), to: key(260), limit: 500 })
    if (!r.ok) throw new Error('scan')
    expect(r.rows.map((x) => x.key)).toEqual(Array.from({ length: 210 }, (_, i) => key(50 + i)))
    expect(r.more).toBe(false)
  })
  test('an answer stops before the row that would take it over 4 MiB, the first row always', { timeout: 120_000 }, async () => {
    // 60 rows of 100 000 bytes: 41 rows are 4 100 000 + keys bytes, under 4 MiB (4 194 304); the 42nd is over
    const b = await seed(60, (i) => String(i % 10).repeat(100_000))
    const r1 = await b.scan({ from: 'c/', limit: 500 })
    if (!r1.ok) throw new Error('scan')
    expect(r1.rows.length).toBe(41)
    expect(r1.more).toBe(true)
    const r2 = await b.scan({ from: 'c/', after: r1.rows[40]!.key, limit: 500 })
    if (!r2.ok) throw new Error('scan')
    expect(r2.rows.map((x) => x.key)).toEqual(Array.from({ length: 19 }, (_, i) => key(41 + i)))
    expect(r2.more).toBe(false)
  })
})

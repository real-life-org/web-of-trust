// @vitest-environment node
// Snapshots of a built stock (harness/stock-snapshot.ts, harness.html?measure=gestures&save=1 / &stock= /
// &grow=): values of every kind IndexedDB holds come back as they were; a stock built by real ceremonies on
// loopback (the page's own `run`, in memory) is saved, loaded and grown, and the counts in the result are the
// ones found on the restored A; and a table of broken snapshots goes through both entrances, load and grow,
// each refused with the same reason, within a short time, and without a snapshot handed out.
import { beforeAll, describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { decodeValue, encodeValue, keptIndices, snapshotLines, snapshotReader, toBase64, fromBase64, type Restored } from '../../harness/stock-snapshot'
import { countedEntropy, ENTROPY_MAX, loopbackDevice, type LoopbackDevice } from '../../harness/loopback'
import { DOUBLE_DID, mediatorDouble, phoneNet } from '../../harness/mediator-double'
import { virtualClock } from '../../src/platform/fake'
import { succeeded, untilCalm } from '../../harness/gesture-timing'
import type { ContactId, ConversationKey } from '../../src/port'
import { run, type Options, type Outcome, type StockIo } from '../../harness/gesture-measure'
import { HOLDER_CODEC, holderDbName } from '../../src/adapters/rltp'

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })

describe('values', () => {
  it('every kind of value IndexedDB holds comes back as it was', () => {
    const buf = new Uint8Array([9, 1, 2, 3, 4, 9]).buffer
    const value = {
      bytes: new Uint8Array(buf, 1, 4),
      buffer: new Uint8Array([5, 6]).buffer,
      ints: new Int16Array([-2, 300]),
      floats: new Float64Array([1.5, -0]),
      big: new BigUint64Array([2n ** 63n]),
      when: new Date(1_700_000_000_000),
      map: new Map<unknown, unknown>([['a', new Uint8Array([1])], [2, null]]),
      set: new Set(['x', 'y']),
      n: [NaN, Infinity, -Infinity, -0, 1],
      nothing: undefined,
      bigint: 12345678901234567890n,
      $: 'a key that looks like a tag',
      nested: [{ $: 'Uint8Array', b: 'not a tag' }],
    }
    const back = decodeValue(JSON.parse(JSON.stringify(encodeValue(value)))) as typeof value
    expect(back).toEqual(value)
    expect(back.bytes).toBeInstanceOf(Uint8Array)
    expect([...back.bytes]).toEqual([1, 2, 3, 4])
    expect(back.buffer).toBeInstanceOf(ArrayBuffer)
    expect(back.ints).toBeInstanceOf(Int16Array)
    expect(Object.is(back.n[3], -0)).toBe(true)
    expect('nothing' in back).toBe(true)
  })

  it('a value of a kind it cannot carry is refused, never written wrong', () => {
    expect(() => encodeValue({ f: () => 1 })).toThrow(/cannot be exported/)
    expect(() => encodeValue(new (class X {})())).toThrow(/cannot be exported/)
  })

  it('an entropy position outside its bound is refused before anything is skipped', () => {
    for (const bad of [-1, 1.5, Infinity, NaN, ENTROPY_MAX + 1]) expect(() => countedEntropy(1, bad), String(bad)).toThrow(/no entropy position/)
    // a skip is the same as taking: a device reopened continues where it stood
    const taken = countedEntropy(1, 0)
    taken.uuid()
    expect(countedEntropy(1, 16).uuid()).toBe(taken.uuid())
  })
})

// ── a real stock, through the page's own run ─────────────────────────────────────────────────────────────

const COUNTS = { peers: 3, msgs: 1, pending: 1 }
const opts = (x: Partial<Options>): Options => ({ ...COUNTS, realIdb: false, memoryReads: true, only: true, build: 'test-build', lib: 'test-lib', ...x })

/** the hand-over in memory: the lines a snapshot is read from, and the snapshots handed out */
function io(lines: readonly string[] | null) {
  const out: string[][] = []
  const io: StockIo = {
    async take(reader) {
      try {
        for (const l of lines ?? []) await reader.push(l)
        return reader.end()
      } finally {
        reader.dispose()
      }
    },
    async give(g) {
      const got: string[] = []
      for await (const l of g) got.push(l)
      out.push(got)
    },
  }
  return { io, out }
}

const runOn = (o: Options, lines: readonly string[] | null) => {
  const h = io(lines)
  return { done: run(o, null, null, () => undefined, () => undefined, h.io), out: h.out }
}

/** a refusal within `ms`, or the failure that it hung */
const within = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no result within ${ms} ms: it hangs`)), ms))])

type Line = Record<string, unknown> & { kind: string }
const parse = (lines: readonly string[]): Line[] => lines.map((l) => JSON.parse(l) as Line)
const text = (ls: readonly Line[]): string[] => ls.map((l) => JSON.stringify(l))
/** the lines with the end line's count fixed to what precedes it (a case breaks one rule only) */
const recount = (ls: Line[]): Line[] => ls.map((l, i) => (l.kind === 'end' ? { ...l, lines: i } : l))
const edit = (lines: readonly string[], fn: (ls: Line[]) => Line[], keepCount = false): string[] => {
  const ls = fn(parse(lines))
  return text(keepCount ? ls : recount(ls))
}
const at = (ls: Line[], pred: (l: Line) => boolean, n = 0): number => {
  const i = ls.map((l, k) => (pred(l) ? k : -1)).filter((k) => k >= 0)[n]
  if (i === undefined) throw new Error('the case finds no such line')
  return i
}
const set = (ls: Line[], pred: (l: Line) => boolean, fn: (l: Line) => Line, n = 0): Line[] => {
  const i = at(ls, pred, n)
  return ls.map((l, k) => (k === i ? fn(l) : l))
}
const drop = (ls: Line[], pred: (l: Line) => boolean, n = 0): Line[] => {
  const i = at(ls, pred, n)
  return ls.filter((_, k) => k !== i)
}
const isKind = (k: string) => (l: Line) => l.kind === k
const header = (fn: (h: Line) => Line) => (ls: Line[]) => set(ls, isKind('header'), fn)
const world = (fn: (m: Record<string, unknown> & { peers: Record<string, unknown>[]; open: string[] }) => unknown) => (ls: Line[]) =>
  set(ls, isKind('world'), (l) => ({ ...l, meta: fn(structuredClone(l.meta) as never) }))
const device = (owner: string) => (l: Line) => l.kind === 'device' && l.owner === owner
const sectionOf = (ls: Line[], owner: string): [number, number] => {
  const a = at(ls, device(owner))
  let b = a + 1
  while (b < ls.length && ls[b]!.kind !== 'device' && ls[b]!.kind !== 'end') b++
  return [a, b]
}

let base: string[]
let withBlobs: string[]
let built: Outcome

beforeAll(async () => {
  const r = runOn(opts({ save: true }), null)
  built = await r.done
  expect(r.out).toHaveLength(1)
  base = r.out[0]!
  // the same stock with its binary values of 1,000 bytes or more in blob lines of 40,000 bytes, and with
  // rows of every binary kind besides the state in A's holder database (the adapter reads only `state`): the
  // real writer, with smaller thresholds than a page uses
  const factories = new Map<string, IDBFactory>()
  const reader = snapshotReader({ codec: HOLDER_CODEC, idbFor: (o) => factories.set(o, new IDBFactory()).get(o)! as unknown as globalThis.IDBFactory })
  for (const l of base) await reader.push(l)
  const restored: Restored = reader.end()
  const a = restored.devices[0]!
  const db = await req(a.idb.open(holderDbName(a.device.vault.stores.meta.get('active') as string)))
  const tx = db.transaction('holder', 'readwrite')
  tx.objectStore('holder').put({ bytes: new Uint8Array(5000).map((_, i) => i % 256), f: new Float32Array([1.5]), when: new Date(5) }, new Uint8Array([7, 7]).buffer)
  tx.objectStore('holder').put(new Uint8Array([4, 5]).buffer, ['a', 2])
  await new Promise((resolve) => (tx.oncomplete = resolve))
  db.close()
  const { kind: _k, format: _f, version: _v, ...h } = restored.header
  void [_k, _f, _v]
  const lines: string[] = []
  for await (const l of snapshotLines(h, { clock: restored.clock, mediator: restored.mediator, meta: restored.meta }, restored.devices, { min: 1000, part: 40_000 })) lines.push(l)
  withBlobs = lines
}, 180_000)

describe('a stock saved, loaded and grown', () => {
  it('the build saves a snapshot of its stock; the result counts what the stock check found', () => {
    expect(built.counts).toEqual(COUNTS)
    expect(built.gestures).toEqual([])
    const h = parse(base)[0]!
    expect(h).toMatchObject({ peers: 3, msgs: 1, pending: 1, check: { contacts: 3, conversations: 3, openOut: 3, pendingOut: 3 }, build: 'test-build', lib: 'test-lib' })
    expect(h.sessions).toMatchObject([{ from: 0, to: 3, build: 'test-build', lib: 'test-lib' }])
    // A and the online contacts the gestures go to, P1 and P2
    expect(parse(base).filter(isKind('device')).map((l) => l.owner)).toEqual(['A', 'P1', 'P2'])
    expect(built.stock.join('\n')).toMatch(/state of A: \d+ bytes of JSON text/)
  })

  it('a snapshot with blobs and binary rows of every kind loads, and its rows come back as they were', async () => {
    expect(parse(withBlobs).filter(isKind('blob')).length).toBeGreaterThan(5)
    const factories: IDBFactory[] = []
    const reader = snapshotReader({ codec: HOLDER_CODEC, idbFor: () => factories[factories.push(new IDBFactory()) - 1]! as unknown as globalThis.IDBFactory })
    for (const l of withBlobs) await reader.push(l)
    const a = reader.end().devices[0]!
    const db = await req(a.idb.open(holderDbName(a.device.vault.stores.meta.get('active') as string)))
    const os = db.transaction('holder').objectStore('holder')
    const row = (await req(os.get(new Uint8Array([7, 7]).buffer))) as { bytes: Uint8Array; f: Float32Array; when: Date }
    expect(row.bytes).toEqual(new Uint8Array(5000).map((_, i) => i % 256))
    expect(row.f).toEqual(new Float32Array([1.5]))
    expect(row.when).toEqual(new Date(5))
    expect(await req(os.get(['a', 2]))).toEqual(new Uint8Array([4, 5]).buffer)
    db.close()
    const loaded = await runOn(opts({ stock: 'blobs' }), withBlobs).done
    expect(loaded.counts).toEqual(COUNTS)
  }, 60_000)

  it('load: the counts are the ones found on the restored A; grow: the new snapshot describes the grown stock, and loads', async () => {
    const loaded = await runOn(opts({ stock: 'base' }), base).done
    expect(loaded.counts).toEqual(COUNTS)
    expect(loaded.source[0]).toMatch(/^stock: from the snapshot base, built .* 0→3 contacts/)
    const g = runOn(opts({ stock: 'base', grow: 4, save: true }), base)
    const grown = await g.done
    expect(grown.counts).toEqual({ ...COUNTS, peers: 4 })
    const h = parse(g.out[0]!)[0]!
    expect(h).toMatchObject({ peers: 4, msgs: 1, pending: 1, check: { contacts: 4, conversations: 4, openOut: 3, pendingOut: 3 } })
    expect((h.sessions as { from: number; to: number }[]).map((s) => [s.from, s.to])).toEqual([[0, 3], [3, 4]])
    const again = await runOn(opts({ stock: 'grown' }), g.out[0]!).done
    expect(again.counts).toEqual({ ...COUNTS, peers: 4 })
  }, 120_000)

  it('restored on loopback, A and a kept contact reopen and the three gestures work', async () => {
    const reader = snapshotReader({ codec: HOLDER_CODEC, idbFor: () => new IDBFactory() as unknown as globalThis.IDBFactory })
    for (const l of base) await reader.push(l)
    const r = reader.end()
    const med = mediatorDouble(DOUBLE_DID, () => Date.now(), { restore: r.mediator, log: false })
    const clock = virtualClock(r.clock, 'UTC')
    const all: LoopbackDevice[] = []
    for (const d of r.devices)
      all.push(await loopbackDevice({ carrier: { mediator: { did: med.did, net: phoneNet(med.net).net } }, id: d.owner, name: d.owner, words: '', clock, seed: d.seed, ceremony: 'shared-connect', idb: d.idb as unknown as IDBFactory, existing: { device: d.device, entropyUsed: d.entropy } }))
    const settle = () =>
      untilCalm(
        async () => {
          await med.settled()
          for (const p of all) await p.port.session()?.idle()
          await new Promise((x) => setTimeout(x, 0))
        },
        () => all.every((p) => (p.port.session()?.transportBusy() ?? 0) + (p.port.session()?.timerBusy() ?? 0) + (p.port.session()?.holderBusy() ?? 0) === 0),
        5000,
        'the phones',
      )
    await settle()
    const [A, P1] = all as [LoopbackDevice, LoopbackDevice]
    const to = r.meta.peers[1]!.id as ContactId
    expect((await A.port.trust.showCard().done).ok).toBe(true)
    expect((await A.port.trust.giveTrust(to).done).ok).toBe(true)
    await settle()
    clock.advance(60_000)
    const sent = succeeded(await A.port.trust.send(`c:${to}`, 'after the restore', 'after-1').done, 'send after restore')
    await settle()
    const conv = A.port.stores.conversation(`c:${to}` as ConversationKey).get()
    const item = conv.status === 'ready' ? conv.value.items.find((i) => i.kind === 'message' && i.id === sent.messageId) : undefined
    expect(item && 'delivery' in item ? item.delivery?.phase : null).toBe('delivered')
    const atP = P1.port.stores.contacts.get()
    if (atP.status !== 'ready' || !atP.value[0]) throw new Error('no contact at P1')
    const convP = P1.port.stores.conversation(`c:${atP.value[0].id}` as ConversationKey).get()
    expect(convP.status === 'ready' && convP.value.items.some((i) => i.kind === 'message' && i.text === 'after the restore')).toBe(true)
    for (const d of all) await d.port.runtime.lock('user')
  }, 120_000)

  it('a refused snapshot leaves no connection open: its databases can be deleted at once', async () => {
    const to = new IDBFactory()
    const reader = snapshotReader({ codec: HOLDER_CODEC, idbFor: () => to as unknown as globalThis.IDBFactory })
    const ls = parse(base)
    const firstRows = at(ls, isKind('rows'))
    for (const l of base.slice(0, firstRows + 1)) await reader.push(l)
    // the database's other stores owe rows: a device line now is refused
    await expect(reader.push(base[at(ls, device('P1'))]!)).rejects.toThrow(/rows fewer than declared|missing/)
    const names = (await to.databases()).map((d) => d.name!)
    expect(names.length).toBeGreaterThan(0)
    for (const n of names)
      await expect(
        new Promise((resolve, reject) => {
          const r = to.deleteDatabase(n)
          r.onsuccess = () => resolve('deleted')
          r.onblocked = () => reject(new Error(`${n} blocked: a connection stayed open`))
        }),
      ).resolves.toBe('deleted')
    await expect(reader.push(base[0]!)).rejects.toThrow(/after the snapshot was refused/)
  })
})

// ── broken snapshots, through both entrances ─────────────────────────────────────────────────────────────

const H = (fn: (h: Record<string, unknown>) => Record<string, unknown>) => header((h) => fn({ ...h }) as Line)
const entropyOf = (owner: string, k: string, v: unknown) => (ls: Line[]) =>
  set(ls, device(owner), (l) => {
    const e = { ...(l.entropy as Record<string, unknown>) }
    if (v === undefined) delete e[k]
    else e[k] = v
    return { ...l, entropy: e }
  })
const blobLines = (ls: Line[]) => ls.map((l, i) => (l.kind === 'blob' ? i : -1)).filter((i) => i >= 0)


/** the first rows line with at least `n` rows */
const rowsWith = (ls: Line[], n: number) => at(ls, (l) => l.kind === 'rows' && (l.rows as unknown[]).length >= n)
/** A's holder database with one more store, `extra` (key path `keyPath`), holding `rows` (encoded as the
 *  writer encodes them): the adapter reads only its own stores, so the stock loads as long as the rows do */
const extraStore = (keyPath: string | null, rows: unknown[][]) => (ls: Line[]): Line[] => {
  const i = at(ls, (l) => l.kind === 'db' && l.owner === 'A')
  const withStore = ls.map((l, k) => (k === i ? { ...l, stores: [...(l.stores as unknown[]), { name: 'extra', rows: rows.length, keyPath, autoIncrement: false, indexes: [] }] } : l))
  return [...withStore.slice(0, i + 1), { kind: 'rows', owner: 'A', db: ls[i]!.name, store: 'extra', rows }, ...withStore.slice(i + 1)]
}

/** [name, the snapshot it starts from, the change, the reason both entrances must give] */
const CASES: [string, () => string[], (ls: Line[]) => Line[], RegExp, boolean?][] = [
  // the header
  ['a header of another format version', () => base, H((h) => ({ ...h, version: 1 })), /format version 1/],
  ['a newer holder codec', () => base, H((h) => ({ ...h, codec: HOLDER_CODEC + 1 })), /newer than this library/],
  ['header.check.contacts wrong', () => base, H((h) => ({ ...h, check: { ...(h.check as object), contacts: 999 } })), /the header's check \(999 contacts/],
  ['header.check without pendingOut', () => base, H((h) => ({ ...h, check: { contacts: 3, conversations: 3, openOut: 3 } })), /has no pendingOut/],
  ['header.pending 0 (the check still names 3 open)', () => base, H((h) => ({ ...h, pending: 0 })), /the header's check .* is not what 3 contacts with 0 offline give/],
  ['header.pending 0 with a check to match', () => base, H((h) => ({ ...h, pending: 0, check: { contacts: 3, conversations: 3, openOut: 0, pendingOut: 0 } })), /contact 0 is offline; the header names the first 0 offline/],
  ['header.peers 4', () => base, H((h) => ({ ...h, peers: 4, check: { contacts: 4, conversations: 4, openOut: 3, pendingOut: 3 }, sessions: [{ ...(h.sessions as object[])[0], to: 4 }] })), /the world lists 3 contacts, the header 4/],
  ['header.msgs 2 (only the restored stock can tell)', () => base, H((h) => ({ ...h, msgs: 2 })), /not what the run built: .*2 messages|expected 2/],
  ['header.stateBytes off by one', () => base, H((h) => ({ ...h, stateBytes: (h.stateBytes as number) + 1 })), /restored state of A has \d+ bytes, the header says/],
  ['sessions that do not reach the count', () => base, H((h) => ({ ...h, sessions: [{ ...(h.sessions as object[])[0], to: 2 }] })), /sessions end at 2 contacts/],
  // the world
  ['a contact missing from the world', () => base, world((m) => ({ ...m, peers: m.peers.slice(0, 2) })), /the world lists 2 contacts, the header 3/],
  ['a second contact offline in the world', () => base, world((m) => ({ ...m, peers: m.peers.map((p, i) => (i === 2 ? { ...p, offline: true } : p)) })), /contact 2 is offline; the header names the first 1 offline/],
  ['an open message named twice', () => base, world((m) => ({ ...m, open: [m.open[0], m.open[0], m.open[1]] })), /open message .* named twice/],
  ['a contact id named twice', () => base, world((m) => ({ ...m, peers: m.peers.map((p, i) => (i === 1 ? { ...p, id: m.peers[0]!.id } : p)) })), /contact 1: id .* named twice/],
  ['a negative clock', () => base, (ls) => set(ls, isKind('world'), (l) => ({ ...l, clock: -1 })), /clock -1/],
  // sections
  ['no world', () => base, (ls) => drop(ls, isKind('world')), /mediator out of order/],
  ['the mediator twice', () => base, (ls) => [...ls.slice(0, 3), ls[2]!, ...ls.slice(3)], /mediator out of order, or twice/],
  ['the devices in another order', () => base, (ls) => {
    const [a1, b1] = sectionOf(ls, 'P1')
    const [a2, b2] = sectionOf(ls, 'P2')
    return [...ls.slice(0, a1), ...ls.slice(a2, b2), ...ls.slice(a1, b1), ...ls.slice(b2)]
  }, /device P2 where P1 was due/],
  ['device A twice', () => base, (ls) => {
    const [a, b] = sectionOf(ls, 'A')
    return [...ls.slice(0, b), ...ls.slice(a, b), ...ls.slice(b)]
  }, /device A where P1 was due/],
  ['a kept device missing', () => base, (ls) => {
    const [a, b] = sectionOf(ls, 'P2')
    return [...ls.slice(0, a), ...ls.slice(b)]
  }, /device P2 is missing/],
  ['an unknown device (an offline contact)', () => base, (ls) => {
    const [a, b] = sectionOf(ls, 'P2')
    return [...ls.slice(0, b), ...ls.slice(a, b).map((l) => ({ ...l, owner: 'P0' })), ...ls.slice(b)]
  }, /device P0 where no more devices was due/],
  ['a database missing', () => base, (ls) => {
    const [a, b] = sectionOf(ls, 'P1')
    const appDb = at(ls.slice(a, b), isKind('db'), 1) + a
    let end = appDb + 1
    while (ls[end]!.kind === 'rows' || ls[end]!.kind === 'blob') end++
    return [...ls.slice(0, appDb), ...ls.slice(end)]
  }, /database .* is missing/],
  ['rows missing', () => base, (ls) => drop(ls, isKind('rows'), 1), /rows fewer than declared/],
  ['an unknown line', () => base, (ls) => [...ls.slice(0, -1), { kind: 'comment' }, ls[ls.length - 1]!], /unknown line "comment"/],
  ['an end that counts wrong', () => base, (ls) => recount(ls).map((l) => (l.kind === 'end' ? { ...l, lines: (l.lines as number) + 1 } : l)), /the end counts \d+ lines/, true],
  ['no end line', () => base, (ls) => ls.slice(0, -1), /cut short/, true],
  ['a line after the end', () => base, (ls) => [...recount(ls), ls[0]!], /a line after the end/, true],
  // entropy positions
  ['entropy negative', () => base, entropyOf('A', 'identity', -1), /no entropy position/],
  ['entropy fractional', () => base, entropyOf('P1', 'platform', 1.5), /no entropy position/],
  ['entropy huge', () => base, entropyOf('A', 'identity', ENTROPY_MAX + 1), /no entropy position/],
  ['entropy missing', () => base, entropyOf('A', 'platform', undefined), /entropy has no platform/],
  // blobs
  ['a blob truncated (its last part missing)', () => withBlobs, (ls) => {
    const b = blobLines(ls)
    const id = ls[b[0]!]!.id
    const last = b.filter((i) => ls[i]!.id === id).pop()!
    return ls.filter((_, i) => i !== last)
  }, /blob 0 is incomplete/],
  ['a blob part longer than due', () => withBlobs, (ls) => {
    const i = blobLines(ls)[1]!
    return ls.map((l, k) => (k === i ? { ...l, b: toBase64(new Uint8Array([...fromBase64(l.b as string), 1, 2, 3])) } : l))
  }, /has \d+ bytes, \d+ were due/],
  ['blob parts out of order', () => withBlobs, (ls) => {
    const [, i, j] = blobLines(ls)
    return ls.map((l, k) => (k === i ? ls[j!]! : k === j ? ls[i!]! : l))
  }, /continues at byte/],
  ['a blob part repeated over the next one', () => withBlobs, (ls) => {
    const [i, j] = blobLines(ls)
    return ls.map((l, k) => (k === j ? ls[i!]! : l))
  }, /blob 0 where blob 1 was due|continues at byte/],
  ['a blob given and never used', () => withBlobs, (ls) => {
    const last = blobLines(ls).pop()!
    const next = Math.max(...blobLines(ls).map((i) => ls[i]!.id as number)) + 1
    return [...ls.slice(0, last + 1), { kind: 'blob', id: next, len: 3, at: 0, b: toBase64(new Uint8Array([1, 2, 3])) }, ...ls.slice(last + 1)]
  }, /blob \d+ is used by no row/],
  ['a blob used twice', () => withBlobs, (ls) => {
    // the row that uses blob 1 names blob 0 instead, which a row took already
    const i = ls.findIndex((l) => l.kind === 'rows' && JSON.stringify(l.rows).includes('"blob":1'))
    return ls.map((l, k) => (k === i ? (JSON.parse(JSON.stringify(l).replace('"blob":1}', '"blob":0}')) as Line) : l))
  }, /blob 0 is used by a row but was not given, or is used twice/],
  // one identifier, one entry: a second one is refused, never written over the first
  ['a row repeated over the next one (the same key twice in a store)', () => base, (ls) => {
    const i = rowsWith(ls, 2)
    return ls.map((l, k) => (k === i ? { ...l, rows: [(l.rows as unknown[])[0], ...(l.rows as unknown[]).slice(1).map((r, j) => (j === 0 ? (l.rows as unknown[])[0] : r))] } : l))
  }, /has the key .* twice/],
  ['a row key twice across two rows lines', () => base, (ls) => {
    const i = rowsWith(ls, 2)
    const l = ls[i]!
    const rows = l.rows as [unknown, unknown][]
    const half = Math.ceil(rows.length / 2)
    const second = rows.slice(half).map((r, j) => (j === 0 ? [rows[0]![0], r[1]] : r))
    return [...ls.slice(0, i), { ...l, rows: rows.slice(0, half) }, { ...l, rows: second }, ...ls.slice(i + 1)]
  }, /has the key .* twice/],
  ['keys 0 and -0 in one store (equal for IndexedDB)', () => base, extraStore(null, [[0, 'a'], [{ $: 'number', v: '-0' }, 'b']]), /store extra has the key .* twice/],
  ['a binary key as Uint8Array and as ArrayBuffer with equal bytes', () => base, extraStore(null, [[{ $: 'Uint8Array', b: toBase64(new Uint8Array([1, 2])) }, 'a'], [{ $: 'ArrayBuffer', b: toBase64(new Uint8Array([1, 2])) }, 'b']]), /store extra has the key .* twice/],
  ['an array key twice', () => base, extraStore(null, [[['a', 1], 'x'], [['a', 1], 'y']]), /store extra has the key .* twice/],
  ['an in-line key twice', () => base, extraStore('id', [[1, { id: 1 }], [1, { id: 1, other: true }]]), /store extra has the key .* twice/],
  ['an in-line key that differs from the exported key', () => base, extraStore('id', [[1, { id: 2 }]]), /its in-line key .* differs from the key it was exported under/],
  ['an in-line key missing from the value', () => base, extraStore('id', [[1, { other: 1 }]]), /its in-line key .* differs from the key it was exported under|has no in-line key/],
  ['a database twice', () => base, (ls) => {
    const [a, b] = sectionOf(ls, 'P1')
    const app = at(ls.slice(a, b), isKind('db'), 1) + a
    return [...ls.slice(0, b), ...ls.slice(app, b), ...ls.slice(b)]
  }, /database .* where none was due/],
  ['an index named twice in a store', () => base, (ls) => set(ls, isKind('db'), (l) => ({ ...l, stores: (l.stores as Record<string, unknown>[]).map((x, i) => (i === 0 ? { ...x, indexes: [{ name: 'i', keyPath: 'x', unique: false, multiEntry: false }, { name: 'i', keyPath: 'y', unique: false, multiEntry: false }] } : x)) })), /its stores cannot be made/],
  ['a store named twice in a database', () => base, (ls) => set(ls, isKind('db'), (l) => ({ ...l, stores: [...(l.stores as unknown[]), (l.stores as unknown[])[0]] })), /store .* twice/],
  ['a device with another device\'s seed', () => base, (ls) => set(ls, device('P2'), (l) => ({ ...l, seed: ls[at(ls, device('P1'))]!.seed })), /device P2 has seed \d+, made with/],
  ['a device with another device\'s identity', () => base, (ls) => {
    const a = ls[at(ls, device('A'))]!
    return set(ls, device('P1'), (l) => ({ ...l, vault: a.vault, databases: a.databases }))
  }, /device P1 has the identity of device A/],
  ['a blob id given twice', () => withBlobs, (ls) => {
    const b = blobLines(ls)
    const firstOf1 = b.find((i) => ls[i]!.id === 1)!
    return [...ls.slice(0, firstOf1), ls[b[0]!]!, ...ls.slice(firstOf1)]
  }, /blob 0 where blob 1 was due/],
  ['the mediator\'s frames for a client twice', () => base, (ls) => {
    const i = at(ls, isKind('mediator.held'))
    return [...ls.slice(0, i + 1), ls[i]!, ...ls.slice(i + 1)]
  }, /the mediator's frames for .* twice/],
  ['a held frame named twice', () => base, (ls) => set(ls, (l) => l.kind === 'mediator.held' && (l.frames as unknown[]).length > 0, (l) => ({ ...l, frames: [...(l.frames as unknown[]), (l.frames as unknown[])[0]] })), /name a frame twice/],
  ['a client named twice in the mediator\'s last frames', () => base, (ls) => set(ls, isKind('mediator'), (l) => ({ ...l, last: [...(l.last as unknown[]), (l.last as unknown[])[0]] })), /last names a client twice/],
  ['a key named twice in a vault', () => base, (ls) =>
    set(ls, device('A'), (l) => {
      const v = structuredClone(l.vault) as { meta: { v: unknown[] } }
      v.meta.v.push(v.meta.v[0])
      return { ...l, vault: v }
    }), /names a key twice/],
]

/** [name, the snapshot it starts from, a change of the text itself, the reason]: what an edit through
 *  JSON.parse cannot express (a key named twice inside one object) */
const RAW: [string, () => string[], (lines: string[]) => string[], RegExp][] = [
  ['an entropy source named twice in a device line', () => base, (lines) => lines.map((l) => (l.startsWith('{"kind":"device","owner":"A"') ? l.replace('"entropy":{"identity":', '"entropy":{"identity":0,"identity":') : l)), /line \d+ is not in the form the writer writes/],
  ['a header field named twice', () => base, (lines) => [lines[0]!.replace('"peers":3', '"peers":3,"peers":4'), ...lines.slice(1)], /line 1 is not in the form the writer writes/],
]

/** both entrances refuse `lines` alike, within a short time, and hand nothing out */
async function refusedAlike(lines: string[], reason: RegExp) {
  const results: string[] = []
  for (const o of [opts({ stock: 'case' }), opts({ stock: 'case', grow: 4, save: true })]) {
    const r = runOn(o, lines)
    const e = await within(r.done.then(() => null), 15_000).catch((x: unknown) => x as Error)
    expect(e, `${o.grow ? 'grow' : 'load'} took it`).toBeInstanceOf(Error)
    expect(r.out, 'a snapshot was handed out').toEqual([])
    results.push((e as Error).message)
  }
  expect(results[0]).toMatch(reason)
  expect(results[1]).toBe(results[0])
}

describe('a broken snapshot is refused alike by load and by grow, at once, and nothing is handed out', () => {
  it('the cases start from snapshots both entrances take', () => {
    expect(keptIndices((parse(base).find(isKind('world'))!.meta as { peers: never }).peers)).toEqual([1, 2])
  })
  it('a store of keys IndexedDB tells apart (numbers, dates, strings, binary, arrays; in-line and out-of-line) loads through both entrances, every row standing', async () => {
    const rows = [[5, 'n'], [{ $: 'Date', v: 5 }, 'd'], ['5', 's'], [{ $: 'Uint8Array', b: toBase64(new Uint8Array([5])) }, 'b'], [[5], 'a']]
    for (const lines of [edit(base, extraStore(null, rows)), edit(base, extraStore('id', [[1, { id: 1 }], ['x', { id: 'x' }], [[1, 'x'], { id: [1, 'x'] }]]))]) {
      expect((await runOn(opts({ stock: 'extra' }), lines).done).counts).toEqual(COUNTS)
      expect((await runOn(opts({ stock: 'extra', grow: 4 }), lines).done).counts).toEqual({ ...COUNTS, peers: 4 })
    }
  }, 120_000)
  for (const [name, from, change, reason] of RAW) it(name, () => refusedAlike(change([...from()]), reason), 40_000)
  for (const [name, from, change, reason, keepCount] of CASES)
    it(name, async () => {
      const lines = edit(from(), change, keepCount)
      const results: string[] = []
      for (const o of [opts({ stock: 'case' }), opts({ stock: 'case', grow: 4, save: true })]) {
        const r = runOn(o, lines)
        const e = await within(r.done.then(() => null), 15_000).catch((x: unknown) => x as Error)
        expect(e, `${o.grow ? 'grow' : 'load'} took it`).toBeInstanceOf(Error)
        expect(r.out, 'a snapshot was handed out').toEqual([])
        results.push((e as Error).message)
      }
      expect(results[0]).toMatch(reason)
      expect(results[1]).toBe(results[0])
    }, 40_000)
})

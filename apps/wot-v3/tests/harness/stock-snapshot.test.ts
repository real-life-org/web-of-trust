// @vitest-environment node
// Snapshots of a built stock (harness/stock-snapshot.ts, harness.html?measure=gestures&save=1 / &stock=):
// values of every kind IndexedDB holds come back as they were, large binary values through blob lines;
// the header is checked (format, a newer holder codec refused, a snapshot cut short refused); and a stock
// built by real ceremonies on loopback, exported and restored into fresh databases, reopens: the stock
// check holds on it, refuses it against other counts, and the three gestures still work.
import { describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { BLOB_MIN_BYTES, checkHeader, decodeValue, encodeValue, snapshotLines, snapshotReader, SNAPSHOT_FORMAT, SNAPSHOT_VERSION, type SnapshotDevice } from '../../harness/stock-snapshot'
import { fakeDevice, virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type LoopbackDevice } from '../../harness/loopback'
import { DOUBLE_DID, mediatorDouble, phoneNet, type MediatorDouble } from '../../harness/mediator-double'
import { appDbName, CARRIER_TICK_MS, createPerfProbe, HOLDER_CODEC, holderDbName, type MemoryPerfProbe } from '../../src/adapters/rltp'
import { succeeded, untilCalm } from '../../harness/gesture-timing'
import { checkStock, type StockMeta } from '../../harness/gesture-measure'
import type { ContactId, ConversationKey } from '../../src/port'

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })

const HEADER = { build: 'abc', lib: '0.0.0', codec: 1, peers: 1, msgs: 0, pending: 0, check: { contacts: 1, conversations: 1, openOut: 0, pendingOut: 0 }, stateChars: 10, setupMs: 1, at: 'now', userAgent: 'test' }
const MEDIATOR = { xSecret: new Uint8Array(32).fill(7), oldSecrets: [], held: [['did:x', [['id1', 'text1']]]] as const, sent: [{ did: 'did:x', data: 'ack' }], last: [['did:x', 'text1']] as const }

async function collect(g: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = []
  for await (const l of g) out.push(l)
  return out
}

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
})

describe('databases', () => {
  it('rows with binary keys and values, large ones through blob lines, and the device come back in another factory', async () => {
    const from = new IDBFactory()
    const big = new Uint8Array(BLOB_MIN_BYTES * 2 + 5).map((_, i) => i % 251)
    const open = from.open('db1', 3)
    open.onupgradeneeded = () => {
      open.result.createObjectStore('plain')
      const s = open.result.createObjectStore('keyed', { keyPath: 'id', autoIncrement: true })
      s.createIndex('byName', 'name', { unique: false })
    }
    const db = await req(open)
    const tx = db.transaction(['plain', 'keyed'], 'readwrite')
    tx.objectStore('plain').put({ iv: new Uint8Array([1, 2, 3]), ct: big }, 'state')
    tx.objectStore('plain').put(new Uint8Array([4, 5]).buffer, new Uint8Array([7, 7]).buffer)
    for (let i = 0; i < 600; i++) tx.objectStore('keyed').put({ name: `n${i % 3}`, at: new Date(i), data: new Float32Array([i]) })
    await new Promise((r) => (tx.oncomplete = r))
    db.close()
    const device = fakeDevice()
    device.vault.stores.meta.set('active', 'n1')
    device.vault.stores.vaults.set('n1', { salt: new Uint8Array([1, 2]), text: 'sealed' })
    device.prefs.set('k', 'v')
    device.keystore.set('n1', new Uint8Array([3]))
    const devices: SnapshotDevice[] = [{ owner: 'A', seed: 31, entropy: { identity: 100, platform: 3 }, device, idb: from as unknown as globalThis.IDBFactory, databases: ['db1'] }]
    const lines = await collect(snapshotLines(HEADER, { clock: 1234, mediator: MEDIATOR, meta: { open: ['m1'] } }, devices))
    expect(lines.some((l) => l.startsWith('{"kind":"blob"'))).toBe(true)
    // no line holds the whole large value
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThan(big.length * 1.4)
    const to = new IDBFactory()
    const reader = snapshotReader<{ open: string[] }>({ codec: 1, idbFor: () => to as unknown as globalThis.IDBFactory })
    for (const l of lines) await reader.push(l)
    const r = reader.end()
    expect(r.clock).toBe(1234)
    expect(r.meta).toEqual({ open: ['m1'] })
    expect(r.mediator).toEqual({ ...MEDIATOR, held: [['did:x', [['id1', 'text1']]]], last: [['did:x', 'text1']] })
    const d = r.devices[0]!
    expect(d).toMatchObject({ owner: 'A', seed: 31, entropy: { identity: 100, platform: 3 }, databases: ['db1'] })
    expect(d.device.vault.stores.meta.get('active')).toBe('n1')
    expect(d.device.vault.stores.vaults.get('n1')).toEqual({ salt: new Uint8Array([1, 2]), text: 'sealed' })
    expect(d.device.prefs.get('k')).toBe('v')
    expect(d.device.keystore.get('n1')).toEqual(new Uint8Array([3]))
    const back = await req(to.open('db1'))
    expect(back.version).toBe(3)
    const t2 = back.transaction(['plain', 'keyed'])
    const state = (await req(t2.objectStore('plain').get('state'))) as { iv: Uint8Array; ct: Uint8Array }
    expect(state.ct).toEqual(big)
    expect(await req(t2.objectStore('plain').get(new Uint8Array([7, 7]).buffer))).toEqual(new Uint8Array([4, 5]).buffer)
    expect(await req(t2.objectStore('keyed').count())).toBe(600)
    expect(await req(t2.objectStore('keyed').get(600))).toEqual({ id: 600, name: 'n2', at: new Date(599), data: new Float32Array([599]) })
    expect(await req(t2.objectStore('keyed').index('byName').count('n1'))).toBe(200)
    expect(t2.objectStore('keyed').autoIncrement).toBe(true)
    back.close()
  }, 60_000)
})

describe('the header', () => {
  const header = { kind: 'header', format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, ...HEADER }
  it('refuses another format, another version and a newer codec; an older codec is fine, with a note', () => {
    expect(() => checkHeader({ ...header, format: 'x' }, 1)).toThrow(/header/)
    expect(() => checkHeader({ ...header, version: SNAPSHOT_VERSION + 1 }, 1)).toThrow(/format version/)
    expect(() => checkHeader({ ...header, codec: 5 }, 4)).toThrow(/codec 5, newer than this library's 4/)
    expect(checkHeader({ ...header, codec: 3 }, 4).note).toMatch(/codec 3.*migrated/)
    expect(checkHeader({ ...header, codec: 4 }, 4).note).toBeNull()
  })
  it('a snapshot of a newer codec is refused at its first line; one cut short at its end', async () => {
    const lines = await collect(snapshotLines({ ...HEADER, codec: 9 }, { clock: 1, mediator: MEDIATOR, meta: null }, []))
    await expect(snapshotReader({ codec: 8, idbFor: () => new IDBFactory() as unknown as globalThis.IDBFactory }).push(lines[0]!)).rejects.toThrow(/newer/)
    const short = snapshotReader({ codec: 9, idbFor: () => new IDBFactory() as unknown as globalThis.IDBFactory })
    for (const l of lines.slice(0, -2)) await short.push(l)
    expect(() => short.end()).toThrow(/cut short/)
    const miscount = snapshotReader({ codec: 9, idbFor: () => new IDBFactory() as unknown as globalThis.IDBFactory })
    for (const l of lines.slice(0, -2)) await miscount.push(l)
    await expect(miscount.push(lines[lines.length - 1]!)).rejects.toThrow(/counts/)
  })
})

/** phones on one mediator double, as the measurement page has them */
function phones(med: MediatorDouble, clock: ReturnType<typeof virtualClock>, probe: MemoryPerfProbe) {
  const all: LoopbackDevice[] = []
  const make = async (id: string, seed: number, o: { measured?: boolean; idb?: globalThis.IDBFactory; existing?: Parameters<typeof loopbackDevice>[0]['existing'] } = {}) => {
    const net = phoneNet(med.net)
    const d = await loopbackDevice({
      carrier: { mediator: { did: med.did, net: net.net } },
      id,
      name: id,
      words: LOOPBACK_PHRASES[all.length % LOOPBACK_PHRASES.length]!,
      clock,
      seed,
      ceremony: 'shared-connect',
      ...(o.measured ? { perf: probe, exclusive: true } : {}),
      ...(o.idb ? { idb: o.idb as unknown as IDBFactory } : {}),
      ...(o.existing ? { existing: o.existing } : {}),
    })
    all.push(d)
    return { d, net }
  }
  const settle = async () => {
    let last = ''
    await untilCalm(
      async () => {
        await med.settled()
        for (const p of all) await p.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      },
      () => {
        const busy = all.every((p) => {
          const s = p.port.session()
          return (s?.transportBusy() ?? 0) + (s?.timerBusy() ?? 0) + (s?.holderBusy() ?? 0) === 0
        })
        const now = JSON.stringify(all.map((p) => p.port.session()?.models()?.revision))
        const calm = busy && now === last
        last = now
        return calm
      },
      5000,
      'the phones',
    )
  }
  return { all, make, settle, drop: (d: LoopbackDevice) => all.splice(all.indexOf(d), 1) }
}

describe('a stock built on loopback, exported and restored', () => {
  it('A reopens on the restored databases, the stock check holds, and the three gestures work', async () => {
    const T0 = Date.parse('2026-12-20T10:00:00Z')
    const counts = { peers: 3, msgs: 1, pending: 1 }
    // the build, as the page does it
    const med = mediatorDouble(DOUBLE_DID, () => Date.now(), { log: false })
    const clock = virtualClock(T0, 'UTC')
    const probe = createPerfProbe()
    const w = phones(med, clock, probe)
    const { d: A } = await w.make('A', 31, { measured: true })
    const peers: { index: number; id: ContactId; d: LoopbackDevice; net: ReturnType<typeof phoneNet>; offline: boolean }[] = []
    for (let i = 0; i < counts.peers; i++) {
      const { d: P, net } = await w.make(`P${i}`, 100 + i * 7)
      const { bAtA, aAtB } = await meetOverCeremony(A, P, w.settle)
      for (let t = 0; t < 3; t++) {
        clock.advance(CARRIER_TICK_MS)
        await w.settle()
      }
      succeeded(await A.port.trust.send(`c:${bAtA}`, 'hello from A', `d-${i}`).done, 'send')
      succeeded(await P.port.trust.send(`c:${aAtB}`, 'hello back', `e-${i}`).done, 'send back')
      await w.settle()
      peers.push({ index: i, id: bAtA, d: P, net, offline: false })
    }
    const open: string[] = []
    const off = peers[0]!
    off.net.setOnline(false)
    off.d.platform.network.set('offline')
    off.offline = true
    for (let m = 0; m < 3; m++) open.push(succeeded(await A.port.trust.send(`c:${off.id}`, `pending ${m}`, `p-${m}`).done, 'pending').messageId)
    await w.settle()
    const meta: StockMeta = { peers: peers.map((p) => ({ index: p.index, id: p.id, offline: p.offline, seed: 100 + p.index * 7 })), open, seedA: 31 }
    const before = checkStock(A, counts, meta, probe)
    // every phone closes; A and the first online peer are kept in the snapshot
    for (const p of [A, ...peers.map((x) => x.d)]) await p.port.runtime.lock('user')
    await w.settle()
    const kept = peers[1]!
    const devices: SnapshotDevice[] = [A, kept.d].map((d) => ({ owner: d.id, seed: d.seed, entropy: d.entropyUsed(), device: d.device, idb: d.idb as unknown as globalThis.IDBFactory, databases: [holderDbName(d.ns), appDbName(d.ns)] }))
    const lines = await collect(snapshotLines({ ...HEADER, ...counts, codec: HOLDER_CODEC, check: before.counts }, { clock: clock.now(), mediator: med.dump(), meta }, devices))

    // a fresh world: new factories, a restored double, the clock where it stood
    const reader = snapshotReader<StockMeta>({ codec: HOLDER_CODEC, idbFor: () => new IDBFactory() as unknown as globalThis.IDBFactory })
    for (const l of lines) await reader.push(l)
    const r = reader.end()
    const med2 = mediatorDouble(DOUBLE_DID, () => Date.now(), { restore: r.mediator, log: false })
    const clock2 = virtualClock(r.clock, 'UTC')
    const probe2 = createPerfProbe()
    const w2 = phones(med2, clock2, probe2)
    const rp = r.devices.find((d) => d.owner === kept.d.id)!
    const { d: P } = await w2.make(rp.owner, rp.seed, { idb: rp.idb, existing: { device: rp.device, entropyUsed: rp.entropy } })
    const ra = r.devices.find((d) => d.owner === 'A')!
    const { d: A2 } = await w2.make('A', ra.seed, { measured: true, idb: ra.idb, existing: { device: ra.device, entropyUsed: ra.entropy } })
    // the entropy continues where it stood: no id handed out before comes again
    expect(A2.entropyUsed().identity).toBeGreaterThanOrEqual(ra.entropy.identity)
    expect(A2.ns).toBe(A.ns)
    await w2.settle()
    const after = checkStock(A2, counts, r.meta, probe2)
    expect(after.counts).toEqual(before.counts)
    // the stock check refuses the stock against counts it was not built with
    expect(() => checkStock(A2, { ...counts, msgs: 2 }, r.meta, probe2)).toThrow(/not what the run built/)

    // the three gestures
    expect((await A2.port.trust.showCard().done).ok).toBe(true)
    expect((await A2.port.trust.giveTrust(kept.id).done).ok).toBe(true)
    await w2.settle()
    clock2.advance(60_000)
    const sent = succeeded(await A2.port.trust.send(`c:${kept.id}`, 'after the restore', 'after-1').done, 'send after restore')
    await w2.settle()
    const conv = A2.port.stores.conversation(`c:${kept.id}` as ConversationKey).get()
    if (conv.status !== 'ready') throw new Error('no conversation')
    const item = conv.value.items.find((i) => i.kind === 'message' && i.id === sent.messageId)
    expect(item && 'delivery' in item ? item.delivery?.phase : null).toBe('delivered')
    // and the peer got it
    const atP = P.port.stores.contacts.get()
    if (atP.status !== 'ready' || !atP.value[0]) throw new Error('no contact at the peer')
    const convP = P.port.stores.conversation(`c:${atP.value[0].id}` as ConversationKey).get()
    expect(convP.status === 'ready' && convP.value.items.some((i) => i.kind === 'message' && i.text === 'after the restore')).toBe(true)
    for (const d of w2.all) await d.port.runtime.lock('user')
  }, 120_000)
})

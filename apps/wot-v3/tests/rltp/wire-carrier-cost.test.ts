// @vitest-environment node
// What the custody lease of the VTI mediator costs per holder commit and per opening, and that the cheaper
// lease does exactly what the one before it did (src/adapters/rltp/carrier-mediator.ts, TRANSPORT.md "The
// VTI mediator"). The oracle is the lease as main had it at 458530bd (tests/rltp/reference): both run the
// same event sequences over a mediator double of their own (the same identities, the same device clock),
// and at every quiet point they must have passed the same reports to the holder, stored the same ack
// states, put the same traffic on the wire and published the same carriage and status.
import { describe, expect, it, vi } from 'vitest'
import { deliveryHint, MediatorCarrierAdapter, wrapSealed, WireError, type AckState } from '@real-life/trust-protocol/adapters/vti-mediator'
import { pack as tspPack } from '@openvtc/vti-tsp-js'
import { CARRIER_BUILT_PUBLISH_MS, CARRIER_TICK_MS, mediatorTransport as current, type MediatorCarrierConfig } from '../../src/adapters/rltp/carrier-mediator'
import { mediatorTransport as reference } from './reference/carrier-mediator-458530bd'
import type { AckStore, CarrierOpening, CustodyLease, TransportHandlers } from '../../src/adapters/rltp/transport'
import { deriveWireIdentities, type VtiWire } from '../../src/adapters/rltp/wire'
import { DOUBLE_DID, mediatorDouble, type MediatorDouble } from '../../harness/mediator-double'
import { fakeNetwork, virtualClock, type FakeNetwork, type VirtualClock } from '../../src/platform/fake'
import { bound } from './lines'

type ContactView = Parameters<CustodyLease['carry']>[0][number]
type TransportView = Parameters<CustodyLease['reconcile']>[0]
type TransportEntry = TransportView['entries'][number]
type Make = (cfg: MediatorCarrierConfig) => { lease(): CustodyLease }

const b64u = (u8: Uint8Array) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const turn = () => new Promise((r) => setTimeout(r, 0))

/** the seal vector's public test key: the seals below are of the schema's form, nobody opens them */
const RKID = 'z6LStLK2kxribiLHz6U4vpGfzMtmgc4q5WjR4mvhS6KG1W16'
const sealFor = (tag: string) => {
  const bytes = (n: number, k: number) => Uint8Array.from({ length: n }, (_, i) => (tag.charCodeAt(i % tag.length) * 31 + i * 7 + k) & 0xff)
  return { rkid: RKID, epk: b64u(bytes(32, 1)), nonce: b64u(bytes(12, 2)), ciphertext: b64u(bytes(24, 3)) }
}
const entry = (digest: string, contactId: string, at: number): TransportEntry =>
  ({ digest, kind: 'document', envelope: sealFor(digest), type: 't', threadId: 't', recipient: { contactId, rkid: 'r', keyAgreement: 'k' }, attempt: 1, since: at, notAfter: at + 86_400_000 }) as unknown as TransportEntry
const view = (entries: TransportEntry[], at: number): TransportView => ({ ok: true, commitSeq: '1', at, entries: [...entries], answerable: [] }) as unknown as TransportView

const ROOT_A = new Uint8Array(64).fill(1)
const ROOT_B = new Uint8Array(64).fill(2)
const nonceOf = (side: number, k: number) => new Uint8Array(32).fill(side * 64 + k + 1)

/** the identities of relationship k, the same in every world (one mediator DID: the double's) */
interface Rel {
  readonly k: number
  readonly contact: ContactView
  readonly a: Awaited<ReturnType<typeof deriveWireIdentities>>
  readonly b: Awaited<ReturnType<typeof deriveWireIdentities>>
}
const rels = new Map<number, Promise<Rel>>()
const relOf = (k: number): Promise<Rel> => {
  let r = rels.get(k)
  if (!r) {
    r = (async () => {
      const hintB = await deliveryHint(ROOT_B, DOUBLE_DID, nonceOf(1, k))
      const contact = { id: `c${k}`, aliases: [], relationships: [bound({ id: `r${k}`, tuples: 1, chainedFrom: [], carrierNonce: { nonce: b64u(nonceOf(0, k)), generation: '1' }, counterpartDeliveryHints: [hintB] })] } as unknown as ContactView
      return { k, contact, a: await deriveWireIdentities(ROOT_A, DOUBLE_DID, nonceOf(0, k)), b: await deriveWireIdentities(ROOT_B, DOUBLE_DID, nonceOf(1, k)) }
    })()
    rels.set(k, r)
  }
  return r
}
/** the m-th carried document from B to A on relationship k, packed once: every world receives the same
 *  bytes (the queue ids in the ack states are the same) */
const frames = new Map<string, Promise<Uint8Array>>()
const frameOf = (k: number, m: number, at: number): Promise<Uint8Array> => {
  const key = `${k}/${m}`
  let f = frames.get(key)
  if (!f) {
    f = (async () => {
      const r = await relOf(k)
      const carried = await wrapSealed(sealFor(`in-${k}-${m}`), { issuer: r.b.conn.did, recipient: r.a.conn.did, since: at })
      return (await tspPack(carried.bytes, r.b.conn.did, r.a.conn.did, { senderSigningKey: r.b.conn.edSecret, receiverEncryptionKey: r.a.conn.xPublic })).bytes
    })()
    frames.set(key, f)
  }
  return f
}

/** One process of side A: a lease (the reference's or the current one) over a mediator double of its
 *  own, with relationships 0..n-1. Everything it passes on is recorded. */
interface World {
  readonly lease: CustodyLease
  readonly med: MediatorDouble
  readonly clock: VirtualClock
  readonly net: FakeNetwork
  readonly store: Map<string, unknown>
  /** every ack state write, in order */
  readonly puts: { relId: string; json: string; before: string | undefined }[]
  /** every report to the holder, in order */
  readonly reports: string[]
  /** the custody view the holder offers */
  readonly entries: TransportEntry[]
  readonly ctl: { refuseRouted: Set<string>; hang: Set<string>; held: (() => void)[]; hanging: number }
  readonly rels: Rel[]
  /** the holder's answered documents (`CarrierOpening.answered`) */
  readonly answeredByHolder: Set<string>
  /** holder time ahead of the device clock: the adapters' clocks move at the next call, no tick runs */
  readonly ahead: { ms: number }
}
async function world(make: Make, n: number, at: number, opts: { store?: Map<string, unknown>; ackSeam?: (s: AckStore) => AckStore; answeredByHolder?: Set<string>; med?: MediatorDouble } = {}): Promise<World> {
  const med = opts.med ?? mediatorDouble()
  const clock = virtualClock(at, 'UTC')
  const net = fakeNetwork('online')
  const store = opts.store ?? new Map<string, unknown>()
  const puts: World['puts'] = []
  const reports: string[] = []
  const ctl: World['ctl'] = { refuseRouted: new Set(), hang: new Set(), held: [], hanging: 0 }
  const answeredByHolder = opts.answeredByHolder ?? new Set<string>()
  const ahead = { ms: 0 }
  const seam = (w: VtiWire, key: string): VtiWire =>
    ({
      ...w,
      deposit: async (t, b, m) => {
        if (ctl.hang.has(key)) {
          ctl.hanging++
          await new Promise<void>((r) => ctl.held.push(r))
          ctl.hanging--
        }
        if (m === 'routed' && ctl.refuseRouted.delete(key)) throw new WireError('routed-refused')
        return w.deposit(t, b, m)
      },
    }) as VtiWire
  const acks: AckStore = {
    get: async (k) => store.get(k),
    put: async (k, v) => {
      const before = store.has(k) ? JSON.stringify(store.get(k)) : undefined
      puts.push({ relId: k, json: JSON.stringify(v), before })
      if (v === null) store.delete(k)
      else store.set(k, v)
    },
  }
  const o: CarrierOpening = {
    answered: async (ds) => ds.filter((d) => answeredByHolder.has(d)),
    record: async () => undefined,
    rootIkm: ROOT_A,
    gate: { handOver: async (_e, _w, start) => start() },
    acks,
    when: () => clock.now() + ahead.ms,
    // the test offers the custody view itself, after the opening is built
    offer: () => undefined,
    receiveAtCard: async () => ({ answer: 'taken', recorded: null }),
    diagnose: () => undefined,
  }
  const h: TransportHandlers = { envelope: async () => 'taken', report: (r) => void reports.push(JSON.stringify(r)) }
  const lease = make({ did: med.did, clock, net: med.net, network: net, seam, ...(opts.ackSeam ? { ackSeam: opts.ackSeam } : {}) }).lease()
  const list = await Promise.all(Array.from({ length: n }, (_, k) => relOf(k)))
  lease.start(h, o)
  lease.activate()
  lease.carry(list.map((r) => r.contact))
  await rest(world_(lease, med, ctl))
  return { lease, med, clock, net, store, puts, reports, entries: [], ctl, rels: list, answeredByHolder, ahead }
}
const world_ = (lease: CustodyLease, med: MediatorDouble, ctl: World['ctl']) => ({ lease, med, ctl })

/** until nothing of the lease or the double is in flight but the deposits a seam holds */
async function rest(w: { lease: CustodyLease; med: MediatorDouble; ctl: World['ctl'] }) {
  for (let calm = 0, i = 0; calm < 3; i++) {
    if (i > 2000) throw new Error(`no rest: busy ${w.lease.busy()}, hanging ${w.ctl.hanging}`)
    await w.med.settled()
    await turn()
    calm = w.lease.busy() <= w.ctl.hanging ? calm + 1 : 0
  }
}

/** the events of the order tests: what can interleave at a carried opening */
type Ev =
  | { e: 'send'; k: number }
  | { e: 'offer' }
  | { e: 'leave'; k: number }
  | { e: 'inbound'; k: number }
  | { e: 'answered'; k: number }
  | { e: 'refuse'; k: number }
  | { e: 'hang'; k: number }
  | { e: 'release' }
  | { e: 'drop' }
  | { e: 'offline' }
  | { e: 'online' }
  | { e: 'tick' }
  | { e: 'wait' }
  | { e: 'late' }
const label = (x: Ev) => ('k' in x ? `${x.e}:${x.k}` : x.e)

async function apply(w: World, x: Ev, seq: { docs: number; frames: Map<number, number> }) {
  const reconcile = () => w.lease.reconcile(view(w.entries, w.clock.now() + w.ahead.ms))
  switch (x.e) {
    case 'send':
      w.entries.push(entry(`d${x.k}-${seq.docs++}`, `c${x.k}`, w.clock.now() + w.ahead.ms))
      return reconcile()
    case 'offer':
      return reconcile()
    case 'leave':
      for (let i = w.entries.length - 1; i >= 0; i--) if ((w.entries[i] as TransportEntry).recipient.contactId === `c${x.k}`) w.entries.splice(i, 1)
      return reconcile()
    case 'inbound': {
      const m = (seq.frames.get(x.k) ?? 0) + 1
      seq.frames.set(x.k, m)
      const r = w.rels[x.k] as Rel
      w.med.deliver(r.a.conn.did, await frameOf(x.k, m, w.clock.now()))
      return
    }
    case 'answered': {
      const last = [...w.entries].reverse().find((e) => e.recipient.contactId === `c${x.k}`)
      if (last) {
        w.answeredByHolder.add(last.digest)
        w.lease.answered([last.digest])
      }
      return
    }
    case 'refuse':
      w.ctl.refuseRouted.add(`r${x.k}`)
      return
    case 'hang':
      w.ctl.hang.add(`r${x.k}`)
      return
    case 'release':
      w.ctl.hang.clear()
      for (const r of w.ctl.held.splice(0)) r()
      return
    case 'drop':
      return w.med.dropAll()
    case 'offline':
      return w.net.set('offline')
    case 'online':
      return w.net.set('online')
    case 'tick':
      return w.clock.advance(CARRIER_TICK_MS)
    case 'wait':
      // past the status horizon of a running attempt (60 s): its report turns transport-unreachable
      return w.clock.advance(61_000)
    case 'late':
      // the holder's time passes the status horizon while the device clock stands: no tick runs, only
      // the next call into an adapter moves its clock (a commit's reconcile)
      w.ahead.ms += 61_000
      return
  }
}

/** what a world passed on and shows, at a quiet point; small values, compared as strings */
async function observe(w: World) {
  const byDigest = new Map<string, string[]>()
  for (const r of w.reports) {
    const d = (JSON.parse(r) as { digest: string }).digest
    byDigest.set(d, [...(byDigest.get(d) ?? []), r])
  }
  const acked: string[] = []
  for (const r of w.rels) acked.push(`${r.k}:${(await w.med.ackedBy(r.a.conn.did)).length}`)
  return {
    carriage: JSON.stringify(w.lease.carriage.get()),
    status: JSON.stringify(w.lease.status.get()),
    reports: JSON.stringify([...byDigest].sort(([a], [b]) => a.localeCompare(b))),
    store: JSON.stringify([...w.store].sort(([a], [b]) => a.localeCompare(b))),
    traffic: JSON.stringify({ forwarded: w.med.forwarded.length, direct: w.med.direct.length, acked }),
  }
}

/** a write that stores what the store already held: never by the current lease */
const redundant = (w: World) => w.puts.filter((p) => p.json === p.before).map((p) => p.relId)

/** the same event sequence through the reference and the current lease; at every quiet point both must
 *  agree, and the current one never writes what is stored already */
async function compare(n: number, events: Ev[]) {
  const at = Date.now()
  const old = await world(reference, n, at)
  const now = await world(current, n, at)
  const seqs = [{ docs: 0, frames: new Map<number, number>() }, { docs: 0, frames: new Map<number, number>() }]
  const trail: string[] = ['open']
  const check = async () => {
    const [a, b] = [await observe(old), await observe(now)]
    for (const key of Object.keys(a) as (keyof typeof a)[]) expect(`${trail.join(' ')} → ${key} ${b[key]}`).toBe(`${trail.join(' ')} → ${key} ${a[key]}`)
    expect(redundant(now)).toEqual([])
  }
  await check()
  for (const x of events) {
    trail.push(label(x))
    await apply(old, x, seqs[0] as (typeof seqs)[0])
    await apply(now, x, seqs[1] as (typeof seqs)[1])
    await rest(old)
    await rest(now)
    await check()
  }
  await apply(old, { e: 'release' }, seqs[0] as (typeof seqs)[0])
  await apply(now, { e: 'release' }, seqs[1] as (typeof seqs)[1])
  await old.lease.stop()
  await now.lease.stop()
  return { old, now }
}

/** a seeded generator: the same sequences in every run */
const rng = (seed: number) => {
  let s = seed >>> 0 || 1
  return (m: number) => {
    s ^= s << 13
    s >>>= 0
    s ^= s >>> 17
    s ^= s << 5
    s >>>= 0
    return s % m
  }
}
const randomEvents = (seed: number, n: number, length: number): Ev[] => {
  const r = rng(seed)
  const pick = (): Ev => {
    const k = r(n)
    switch (r(14)) {
      case 0:
      case 1:
        return { e: 'send', k }
      case 2:
        return { e: 'offer' }
      case 3:
        return { e: 'leave', k }
      case 4:
        return { e: 'inbound', k }
      case 5:
        return { e: 'answered', k }
      case 6:
        return { e: 'refuse', k }
      case 7:
        return { e: 'hang', k }
      case 8:
        return { e: 'release' }
      case 9:
        return { e: 'drop' }
      case 10:
        return r(2) === 0 ? { e: 'offline' } : { e: 'online' }
      case 11:
        return { e: 'tick' }
      case 12:
        return { e: 'late' }
      default:
        return { e: 'wait' }
    }
  }
  return Array.from({ length }, pick)
}
const permutations = <T>(xs: T[]): T[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])))

describe('the custody lease of the VTI mediator: the cost of a holder commit and of an opening', () => {
  it('order test: an offer, an inbound frame (report and ack flush), a socket drop and a tick in every order, around a send on one relationship among three: both leases agree at every quiet point', async () => {
    const base: Ev[] = [{ e: 'offer' }, { e: 'inbound', k: 2 }, { e: 'drop' }, { e: 'tick' }]
    for (const order of permutations(base)) await compare(3, [{ e: 'send', k: 0 }, ...order, { e: 'offer' }])
  }, 120_000)

  it('order test: a running attempt that becomes due as unreachable (status horizon), a routed refusal, the network leaving and coming back, in every order around an unrelated commit: both leases agree at every quiet point', async () => {
    const base: Ev[] = [{ e: 'late' }, { e: 'refuse', k: 1 }, { e: 'offline' }, { e: 'online' }]
    for (const order of permutations(base)) await compare(3, [{ e: 'hang', k: 2 }, { e: 'send', k: 2 }, { e: 'send', k: 1 }, ...order, { e: 'send', k: 0 }, { e: 'release' }, { e: 'tick' }])
  }, 120_000)

  it('generated event sequences (sends, offers, withdrawals, inbound frames, answers, refusals, held deposits, drops, the network, ticks, the status horizon): both leases agree at every quiet point', async () => {
    for (let seed = 1; seed <= 12; seed++) await compare(3, randomEvents(seed * 7919, 3, 10))
  }, 240_000)

  it('a reconcile with one changed relationship among many pumps that one: it alone reports and writes, one turn serves all (one timer), and an unchanged relationship whose held attempt passed the status horizon reports in that turn, without a tick', async () => {
    const w = await world(current, 8, Date.now())
    const seq = { docs: 0, frames: new Map<number, number>() }
    await apply(w, { e: 'send', k: 5 }, seq)
    await rest(w)
    // relationship 5's next deposit is held: its attempt runs on
    await apply(w, { e: 'hang', k: 5 }, seq)
    await apply(w, { e: 'send', k: 5 }, seq)
    await rest(w)
    const drains = vi.spyOn(MediatorCarrierAdapter.prototype, 'drainTransitions')
    const timers = vi.spyOn(globalThis, 'setTimeout')
    try {
      let reports = w.reports.length
      let puts = w.puts.length
      w.entries.push(entry('d-3', 'c3', w.clock.now()))
      w.lease.reconcile(view(w.entries, w.clock.now()))
      // the reconcile sets one timer for its pump turn, not one per instance
      expect(timers.mock.calls.filter((c) => c[1] === 0).length).toBe(1)
      await rest(w)
      expect(w.reports.slice(reports).map((r) => (JSON.parse(r) as { digest: string }).digest)).toEqual(['d-3'])
      expect(new Set(w.puts.slice(puts).map((p) => p.relId))).toEqual(new Set(['r3']))
      // one pump: relationship 3's, when its deposit ended (in the reconcile's own turn its new submission
      // has no report yet and its ack state is unchanged: nothing owed, no instance pumped)
      expect(drains.mock.calls.length).toBe(1)
      // the holder's time passes the horizon of relationship 5's running attempt; the device clock stands,
      // so no tick runs: the next commit (a document for relationship 3 again) is what moves the adapters'
      // clocks, and its turn passes relationship 5's changed report on, as the reference's pump of every
      // instance did
      drains.mockClear()
      reports = w.reports.length
      puts = w.puts.length
      w.ahead.ms += 61_000
      w.entries.push(entry('d-3b', 'c3', w.clock.now() + w.ahead.ms))
      w.lease.reconcile(view(w.entries, w.clock.now() + w.ahead.ms))
      await rest(w)
      const got = w.reports.slice(reports).map((r) => JSON.parse(r) as { digest: string; status: string; reason?: string })
      expect(got.filter((r) => r.digest === 'd5-1')).toEqual([{ digest: 'd5-1', status: 'awaiting-transport', reason: 'transport-unreachable' }])
      expect(got.filter((r) => r.digest === 'd-3b').map((r) => r.status)).toEqual(['accepted'])
      expect(got.length).toBe(2)
      // relationship 5 in the reconcile's turn, relationship 3 when its deposit ended
      expect(drains.mock.calls.length).toBe(2)
    } finally {
      drains.mockRestore()
      timers.mockRestore()
    }
    await apply(w, { e: 'release' }, seq)
    await rest(w)
    await w.lease.stop()
  }, 60_000)

  it('growth guard: pump runs and ackState() reads per holder commit grow with the number of instances, not with its square (counted, never timed), and the reference grew with the square', async () => {
    const perCommit = async (make: Make, n: number) => {
      const w = await world(make, n, Date.now())
      const seq = { docs: 0, frames: new Map<number, number>() }
      // a first commit for every relationship: every instance has filed something
      for (let k = 0; k < n; k++) await apply(w, { e: 'send', k }, seq)
      await rest(w)
      const reads = vi.spyOn(MediatorCarrierAdapter.prototype, 'ackState')
      const pumps = vi.spyOn(MediatorCarrierAdapter.prototype, 'drainTransitions')
      try {
        await apply(w, { e: 'send', k: 0 }, seq)
        await rest(w)
        return { reads: reads.mock.calls.length, pumps: pumps.mock.calls.length }
      } finally {
        reads.mockRestore()
        pumps.mockRestore()
        await w.lease.stop()
      }
    }
    const N = 3
    const small = await perCommit(current, N)
    const large = await perCommit(current, 10 * N)
    // one read per instance and pump turn. How many turns a commit takes is the event loop's business (the
    // reconcile's turn and the deposit's turn fall into one or not), so the bound is per instance, with
    // room for TURNS turns, and does not compare two runs with each other: the reference read every
    // instance twice per pump, one pump per instance (below): 2 * n * n, far above TURNS * n at 10 * N
    const TURNS = 6
    expect(small.reads).toBeLessThanOrEqual(TURNS * N)
    expect(large.reads).toBeLessThanOrEqual(TURNS * 10 * N)
    expect(large.pumps).toBe(small.pumps)
    // a commit at which every instance owes a report in the same turn (each one's held attempt passed the
    // status horizon): the turn pumps all of them and publishes once, from the states it read
    const allOwe = async (n: number) => {
      const w = await world(current, n, Date.now())
      const seq = { docs: 0, frames: new Map<number, number>() }
      for (let k = 0; k < n; k++) await apply(w, { e: 'hang', k }, seq)
      for (let k = 0; k < n; k++) await apply(w, { e: 'send', k }, seq)
      await rest(w)
      const reads = vi.spyOn(MediatorCarrierAdapter.prototype, 'ackState')
      const pumps = vi.spyOn(MediatorCarrierAdapter.prototype, 'drainTransitions')
      try {
        const before = w.reports.length
        await apply(w, { e: 'late' }, seq)
        await apply(w, { e: 'offer' }, seq)
        await rest(w)
        expect(w.reports.length - before).toBe(n)
        return { reads: reads.mock.calls.length, pumps: pumps.mock.calls.length }
      } finally {
        reads.mockRestore()
        pumps.mockRestore()
        await apply(w, { e: 'release' }, seq)
        await rest(w)
        await w.lease.stop()
      }
    }
    const owedSmall = await allOwe(N)
    const owedLarge = await allOwe(10 * N)
    expect(owedSmall.pumps).toBe(N)
    expect(owedLarge.pumps).toBe(10 * N)
    expect(owedSmall.reads).toBeLessThanOrEqual(TURNS * N)
    expect(owedLarge.reads).toBeLessThanOrEqual(TURNS * 10 * N)
    const oldSmall = await perCommit(reference, N)
    const oldLarge = await perCommit(reference, 10 * N)
    // the reference: every pump published, and every publish read every instance twice
    expect(oldSmall.reads).toBeGreaterThanOrEqual(2 * N * N)
    expect(oldLarge.reads).toBeGreaterThanOrEqual(2 * 10 * N * 10 * N)
    expect(oldLarge.reads).toBeGreaterThan(TURNS * 10 * N)
    expect(oldLarge.pumps).toBeGreaterThanOrEqual(10 * N)
  }, 120_000)

  it('an opening over a stored state writes no ack state that is unchanged and writes the changed ones (the reference rewrote every one)', async () => {
    const at = Date.now()
    const med = mediatorDouble()
    const store = new Map<string, unknown>()
    const first = await world(current, 4, at, { store, med })
    const seq = { docs: 0, frames: new Map<number, number>() }
    for (const x of [{ e: 'send', k: 0 }, { e: 'send', k: 1 }, { e: 'inbound', k: 2 }, { e: 'send', k: 3 }] as Ev[]) await apply(first, x, seq)
    await rest(first)
    await first.lease.stop()
    expect([...store.keys()].sort()).toEqual(['r0', 'r1', 'r2', 'r3'])
    // relationship 1's document was answered at the holder, its ack state write cut off: the next
    // opening answers its open deposit at the build, and only that state changes
    const open1 = (store.get('r1') as AckState).send?.open.map((x) => x.digest) ?? []
    expect(open1).toEqual(['d1-1'])
    const stored = new Map([...store].map(([k, v]) => [k, JSON.stringify(v)]))
    const second = await world(current, 4, at + 1000, { store, med, answeredByHolder: new Set(['d1-1']) })
    expect(second.puts.map((p) => p.relId)).toEqual(['r1'])
    expect((store.get('r1') as AckState).send?.open).toEqual([])
    for (const k of ['r0', 'r2', 'r3']) expect(JSON.stringify(store.get(k))).toBe(stored.get(k))
    await second.lease.stop()
    // the reference, over the same stored states: a write per relationship
    const third = await world(reference, 4, at + 2000, { store, med })
    expect(third.puts.map((p) => p.relId).sort()).toEqual(['r0', 'r1', 'r2', 'r3'])
    expect(redundant(third).length).toBe(4)
    await third.lease.stop()
  }, 60_000)

  it('a relationship whose N is a displayed card still being built shows starting, and its documents wait for that instance instead of being reported awaiting-transport, as with the reference (the card lookup is a map of the view, not a walk per contact)', async () => {
    for (const make of [reference, current] as Make[]) {
      const med = mediatorDouble()
      const clock = virtualClock(Date.now(), 'UTC')
      const scanner = await relOf(7)
      const nonce = nonceOf(0, 9)
      const reports: string[] = []
      const o: CarrierOpening = {
        answered: async () => [],
        record: async () => undefined,
        rootIkm: ROOT_A,
        gate: { handOver: async (_e, _w, start) => start() },
        acks: { get: async () => undefined, put: async () => undefined },
        when: () => clock.now(),
        offer: () => undefined,
        receiveAtCard: async () => ({ answer: 'later', recorded: null }),
        diagnose: () => undefined,
      }
      const lease = make({ did: med.did, clock, net: med.net }).lease()
      lease.start({ envelope: async () => 'taken', report: (r) => void reports.push(JSON.stringify(r)) }, o)
      lease.activate()
      // other contacts first: the card's relationship is not the first the view names
      const others = await Promise.all([0, 1, 2].map((k) => relOf(k)))
      lease.carry(others.map((r) => r.contact))
      await rest({ lease, med, ctl: { refuseRouted: new Set(), hang: new Set(), held: [], hanging: 0 } })
      lease.display([{ challenge: 'ch-9', nonce: b64u(nonce), rkid: RKID, issuedAt: Math.floor(clock.now() / 1000) * 1000 }])
      // recorded optically while the card's instance is still being built: the view names the relationship
      const hints = (scanner.contact.relationships[0] as { counterpartDeliveryHints: string[] }).counterpartDeliveryHints
      const card = { id: 'c-card', aliases: ['c-card-alias'], relationships: [bound({ id: 'r-card', tuples: 1, chainedFrom: [], carrierNonce: { nonce: b64u(nonce), generation: '1' }, counterpartDeliveryHints: hints })] } as unknown as ContactView
      lease.carry([...others.map((r) => r.contact), card])
      expect(lease.carriage.get().contacts['c-card']).toBe('starting')
      expect(lease.carriage.get().contacts['c-card-alias']).toBe('starting')
      lease.reconcile(view([entry('d-card', 'c-card', clock.now())], clock.now()))
      expect(reports).toEqual([])
      await rest({ lease, med, ctl: { refuseRouted: new Set(), hang: new Set(), held: [], hanging: 0 } })
      // the card's instance is built and binds to the relationship: carried
      expect(lease.carriage.get().contacts['c-card']).toBe('routed')
      await lease.stop()
    }
  }, 60_000)

  it('a crash between the read and the write of a changed ack state: the next opening reads the old state again and writes the change', async () => {
    const at = Date.now()
    const med = mediatorDouble()
    const store = new Map<string, unknown>()
    const first = await world(current, 2, at, { store, med })
    const seq = { docs: 0, frames: new Map<number, number>() }
    await apply(first, { e: 'send', k: 1 }, seq)
    await rest(first)
    await first.lease.stop()
    const before = JSON.stringify(store.get('r1'))
    // the process ends before the write of the answered state lands: the write never reaches the store
    let cut = 0
    const crashing = await world(current, 2, at + 1000, { store, med, answeredByHolder: new Set(['d1-0']), ackSeam: (s) => ({ get: (k) => s.get(k), put: () => (cut++, new Promise<void>(() => undefined)) }) })
    expect(cut).toBe(1)
    expect(JSON.stringify(store.get('r1'))).toBe(before)
    // the process is gone: its instances close, and their writes queue behind the one that never lands
    crashing.lease.deactivate()
    // the next process: the same read, the same change, now written; the unchanged relationship is not
    const next = await world(current, 2, at + 2000, { store, med, answeredByHolder: new Set(['d1-0']) })
    expect(next.puts.map((p) => p.relId)).toEqual(['r1'])
    expect((store.get('r1') as AckState).send?.open).toEqual([])
    await next.lease.stop()
  }, 60_000)

  it('a build that hangs hides no other build\'s result: a contact without a hint shows no-hint within CARRIER_BUILT_PUBLISH_MS while another relationship\'s ack state read never returns (the reference published per build), and both agree again once it returns', async () => {
    const shown: string[] = []
    for (const make of [reference, current] as Make[]) {
      // the read of r1's ack state is held from the moment `hold` is set
      const gate = { hold: false, held: [] as (() => void)[] }
      const ackSeam = (a: AckStore): AckStore => ({
        ...a,
        get: async (k) => {
          if (gate.hold && k === 'r1') await new Promise<void>((r) => gate.held.push(r))
          return a.get(k)
        },
      })
      const w = await world(make, 0, Date.now(), { ackSeam })
      const r1 = await relOf(1)
      const bare = { id: 'c-bare', aliases: [], relationships: [bound({ id: 'r-bare', tuples: 1, chainedFrom: [], carrierNonce: { nonce: b64u(nonceOf(0, 40)), generation: '1' }, counterpartDeliveryHints: [] })] } as unknown as ContactView
      gate.hold = true
      w.lease.carry([bare, r1.contact])
      for (let i = 0; i < 25; i++) await turn()
      expect(gate.held.length).toBe(1)
      // the build of r-bare ended (not carried), the one of r1 runs: published at the latest one period later
      await w.clock.advance(CARRIER_BUILT_PUBLISH_MS)
      for (let i = 0; i < 5; i++) await turn()
      expect(w.lease.carriage.get().contacts['c-bare']).toBe('no-hint')
      expect(w.lease.carriage.get().contacts['c1']).toBe('starting')
      gate.hold = false
      for (const r of gate.held.splice(0)) r()
      await rest(w)
      shown.push(JSON.stringify(w.lease.carriage.get()))
      expect(w.lease.carriage.get().contacts['c-bare']).toBe('no-hint')
      await w.lease.stop()
    }
    expect(shown[1]).toBe(shown[0])
  }, 60_000)
})

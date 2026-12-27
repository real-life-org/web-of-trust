// @vitest-environment node
// How often the custody lease of the VTI mediator publishes its carriage (carrier-mediator.ts `askTurn`,
// TRANSPORT.md "The VTI mediator" rule 6): what happens to single lines in one turn of the event loop is
// published once, nothing of it is lost, and an ended lease publishes nothing more. A publish walks every
// contact and reads every instance's ack state, so one per line grew with the square of the lines.
// Everything is counted, never timed.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as PortModule from '../../src/port'
import type * as VtiMediator from '@real-life/trust-protocol/adapters/vti-mediator'

/** every value the lease sets its carriage to: one per publish, also one equal to the value before */
const seen = vi.hoisted(() => ({ published: [] as string[], hint: null as Promise<void> | null }))
vi.mock('../../src/port', async (orig) => {
  const m = await orig<typeof PortModule>()
  return {
    ...m,
    writableStore: <T,>(initial: T) => {
      const s = m.writableStore(initial)
      if (!(initial && typeof initial === 'object' && 'open' in initial && 'contacts' in initial)) return s
      return {
        ...s,
        set: (v: T) => {
          seen.published.push(JSON.stringify(v))
          s.set(v)
        },
      }
    },
  }
})
vi.mock('@real-life/trust-protocol/adapters/vti-mediator', async (orig) => {
  const m = await orig<typeof VtiMediator>()
  return {
    ...m,
    deliveryHint: async (...a: Parameters<typeof m.deliveryHint>) => {
      if (seen.hint) await seen.hint
      return m.deliveryHint(...a)
    },
  }
})

import { deliveryHint, MediatorCarrierAdapter, wrapSealed } from '@real-life/trust-protocol/adapters/vti-mediator'
import { pack as tspPack } from '@openvtc/vti-tsp-js'
import { mediatorTransport } from '../../src/adapters/rltp/carrier-mediator'
import type { AckStore, CarrierOpening, CustodyLease, TransportHandlers } from '../../src/adapters/rltp/transport'
import { deriveWireIdentities, type VtiWire } from '../../src/adapters/rltp/wire'
import { DOUBLE_DID, mediatorDouble, type MediatorDouble } from '../../harness/mediator-double'
import { fakeNetwork, virtualClock, type VirtualClock } from '../../src/platform/fake'
import { bound } from './lines'

type ContactView = Parameters<CustodyLease['carry']>[0][number]
type TransportView = Parameters<CustodyLease['reconcile']>[0]
type WireState = ReturnType<VtiWire['state']>

const b64u = (u8: Uint8Array) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const turn = () => new Promise((r) => setTimeout(r, 0))
const RKID = 'z6LStLK2kxribiLHz6U4vpGfzMtmgc4q5WjR4mvhS6KG1W16'
const sealFor = (tag: string) => {
  const bytes = (n: number, k: number) => Uint8Array.from({ length: n }, (_, i) => (tag.charCodeAt(i % tag.length) * 31 + i * 7 + k) & 0xff)
  return { rkid: RKID, epk: b64u(bytes(32, 1)), nonce: b64u(bytes(12, 2)), ciphertext: b64u(bytes(24, 3)) }
}
const viewOf = (digest: string, contactId: string, at: number): TransportView =>
  ({ ok: true, commitSeq: '1', at, answerable: [], entries: [{ digest, kind: 'document', envelope: sealFor(digest), type: 't', threadId: 't', recipient: { contactId, rkid: 'r', keyAgreement: 'k' }, attempt: 1, since: at, notAfter: at + 86_400_000 }] }) as unknown as TransportView

const ROOT_A = new Uint8Array(64).fill(1)
const ROOT_B = new Uint8Array(64).fill(2)
const nonceOf = (side: number, k: number) => {
  const n = new Uint8Array(32).fill(side + 1)
  new DataView(n.buffer).setUint32(0, k)
  return n
}
const contactOf = async (k: number, hints?: string[]): Promise<ContactView> =>
  ({ id: `c${k}`, aliases: [], relationships: [bound({ id: `r${k}`, tuples: 1, chainedFrom: [], carrierNonce: { nonce: b64u(nonceOf(0, k)), generation: '1' }, counterpartDeliveryHints: hints ?? [await deliveryHint(ROOT_B, DOUBLE_DID, nonceOf(1, k))] })] }) as unknown as ContactView

/** a lease with lines r0..r(n-1), all carried and at rest */
interface World {
  readonly lease: CustodyLease
  readonly med: MediatorDouble
  readonly clock: VirtualClock
  readonly contacts: ContactView[]
  /** a frame on line k, taken by its wire; its collection waits in the holder's receive until `end(k)` */
  inbound(k: number): Promise<void>
  /** the holder answers for line k: its collection ends (some microtasks later) */
  end(k: number): void
  /** line k's wire changes its state now, as a socket event does */
  wire(k: number, state: WireState): void
  /** what the holder does when a report reaches it */
  onReport: () => void
  readonly ahead: { ms: number }
  /** with `hold`, a deposit goes nowhere and ends when its entry in `held` is called */
  readonly deposits: { hold: boolean; readonly held: (() => void)[] }
}
const open: World[] = []
async function world(n: number, opts: { ackSeam?: (s: AckStore) => AckStore } = {}): Promise<World> {
  const med = mediatorDouble()
  const clock = virtualClock(Date.now(), 'UTC')
  const forced = new Map<string, WireState>()
  const watchers = new Map<string, () => void>()
  const held = new Map<string, () => void>()
  const ahead = { ms: 0 }
  const deposits: World['deposits'] = { hold: false, held: [] }
  const store = new Map<string, unknown>()
  const o: CarrierOpening = {
    answered: async () => [],
    record: async () => undefined,
    rootIkm: ROOT_A,
    gate: { handOver: async (_e, _w, start) => start() },
    acks: { get: async (k) => store.get(k), put: async (k, v) => void (v === null ? store.delete(k) : store.set(k, v)) },
    when: () => clock.now() + ahead.ms,
    offer: () => undefined,
    receiveAtCard: async () => ({ answer: 'taken', recorded: null }),
    diagnose: () => undefined,
  }
  const h: TransportHandlers = {
    envelope: async (_env, via) => {
      await new Promise<void>((r) => held.set(via?.domain ?? '', r))
      return 'taken'
    },
    report: () => w.onReport(),
  }
  const seam = (x: VtiWire, key: string): VtiWire => ({
    ...x,
    state: () => forced.get(key) ?? x.state(),
    deposit: async (...a) => (deposits.hold ? new Promise<void>((r) => deposits.held.push(r)) : x.deposit(...a)),
    onState: (cb) => {
      watchers.set(key, cb)
      return x.onState(cb)
    },
  })
  const lease = mediatorTransport({ did: med.did, clock, net: med.net, network: fakeNetwork('online'), seam, ...(opts.ackSeam ? { ackSeam: opts.ackSeam } : {}) }).lease()
  const contacts = await Promise.all(Array.from({ length: n }, (_, k) => contactOf(k)))
  const w: World = {
    lease,
    med,
    clock,
    contacts,
    ahead,
    deposits,
    onReport: () => undefined,
    async inbound(k) {
      const a = await deriveWireIdentities(ROOT_A, DOUBLE_DID, nonceOf(0, k))
      const b = await deriveWireIdentities(ROOT_B, DOUBLE_DID, nonceOf(1, k))
      const carried = await wrapSealed(sealFor(`in-${k}-${seen.published.length}`), { issuer: b.conn.did, recipient: a.conn.did, since: clock.now() })
      med.deliver(a.conn.did, (await tspPack(carried.bytes, b.conn.did, a.conn.did, { senderSigningKey: b.conn.edSecret, receiverEncryptionKey: a.conn.xPublic })).bytes)
      for (let i = 0; i < 2000 && !held.has(`r${k}`); i++) await turn()
      expect(held.has(`r${k}`)).toBe(true)
    },
    end(k) {
      const r = held.get(`r${k}`)
      held.delete(`r${k}`)
      r?.()
    },
    wire(k, state) {
      forced.set(`r${k}`, state)
      watchers.get(`r${k}`)?.()
    },
  }
  lease.start(h, o)
  lease.activate()
  lease.carry(contacts)
  await rest(w)
  open.push(w)
  return w
}
/** until nothing of the lease or the double is in flight but `holding` collections */
async function rest(w: Pick<World, 'lease' | 'med'>, holding = 0) {
  for (let calm = 0, i = 0; calm < 3; i++) {
    if (i > 5000) throw new Error(`no rest: busy ${w.lease.busy()}`)
    await w.med.settled()
    await turn()
    // a held collection counts twice: itself, and the turn that started it and waits for it
    calm = w.lease.busy() <= 2 * holding ? calm + 1 : 0
  }
}
/** the publishes since here */
const counting = () => {
  const from = seen.published.length
  return () => seen.published.slice(from)
}
/** nothing is shown that a publish now would show differently: the same view given again publishes at once */
const expectCurrent = (w: World, contacts = w.contacts, where = '') => {
  const shown = JSON.stringify([w.lease.carriage.get(), w.lease.status.get()])
  w.lease.carry(contacts)
  expect(`${where} ${shown}`).toBe(`${where} ${JSON.stringify([w.lease.carriage.get(), w.lease.status.get()])}`)
}
const permutations = <T,>(xs: T[]): T[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])))

afterEach(async () => {
  vi.restoreAllMocks()
  seen.hint = null
  for (const w of open.splice(0)) await w.lease.stop()
})

describe('the custody lease of the VTI mediator publishes once for what happens to its lines in one turn', () => {
  it('lines whose collections end together lead to exactly one publish, of the final view; one that ends alone publishes too', async () => {
    const w = await world(6)
    for (let k = 0; k < 5; k++) await w.inbound(k)
    await rest(w, 5)
    w.ahead.ms += 1000
    const since = counting()
    for (let k = 0; k < 5; k++) w.end(k)
    await rest(w)
    expect(since().length).toBe(1)
    expect(w.lease.carriage.get().lastReceiveAt).toBe(w.clock.now() + 1000)
    expectCurrent(w)

    await w.inbound(5)
    await rest(w, 1)
    w.ahead.ms += 1000
    const alone = counting()
    w.end(5)
    await rest(w)
    expect(alone().length).toBe(1)
    expect(w.lease.carriage.get().lastReceiveAt).toBe(w.clock.now() + 2000)
  }, 60_000)

  it('a tick advances every line and ends a collection of each: one publish, shown one turn of the event loop later', async () => {
    const w = await world(8)
    const since = counting()
    await w.clock.advance(5000)
    await rest(w)
    expect(since().length).toBe(1)
    expectCurrent(w)
  }, 60_000)

  it('wires that change their state together lead to one publish, and the change shows after one turn', async () => {
    const w = await world(5)
    const since = counting()
    for (let k = 0; k < 5; k++) w.wire(k, 'unreachable')
    expect(since().length).toBe(0)
    await turn()
    expect(since().length).toBe(1)
    expect(w.lease.status.get().carrier).toBe('unreachable')
  }, 60_000)

  it('order test: two lines that end, a wire that goes down and comes back, a contact that leaves and a turn of the event loop, in every order: nothing that happened stays unpublished', async () => {
    type Ev = 'end 0' | 'end 1' | 'down 2' | 'leave 3' | 'turn'
    const events: Ev[] = ['end 0', 'end 1', 'down 2', 'leave 3', 'turn']
    const w = await world(4)
    for (const order of permutations(events)) {
      await w.inbound(0)
      await w.inbound(1)
      await rest(w, 2)
      let left = w.contacts
      let last = 0
      for (const x of order) {
        // the holder's time of every event is its own: the last end is told from the first
        w.ahead.ms += 1
        if (x === 'end 0' || x === 'end 1') {
          w.end(x === 'end 0' ? 0 : 1)
          // the collection ends in microtasks, still before the next turn
          for (let i = 0; i < 50; i++) await Promise.resolve()
          last = w.clock.now() + w.ahead.ms
        } else if (x === 'down 2') w.wire(2, 'unreachable')
        else if (x === 'leave 3') w.lease.carry((left = w.contacts.slice(0, 3)))
        else await turn()
      }
      const at = order.join(', ')
      await rest(w)
      expect(`${at}: ${w.lease.carriage.get().lastReceiveAt}`).toBe(`${at}: ${last}`)
      expect(`${at}: ${w.lease.status.get().carrier}`).toBe(`${at}: unreachable`)
      expect(`${at}: ${Object.keys(w.lease.carriage.get().contacts).join()}`).toBe(`${at}: c0,c1,c2`)
      expectCurrent(w, left, at)
      w.wire(2, 'connected')
      w.lease.carry(w.contacts)
      await rest(w)
      expect(`${at}: ${w.lease.status.get().carrier}`).toBe(`${at}: connected`)
    }
  }, 240_000)

  it('a change joins a turn already asked for by a pump, also when the pumped line closes before it runs', async () => {
    const w = await world(2)
    const [first, second] = w.contacts as [ContactView, ContactView]
    w.deposits.hold = true
    w.lease.reconcile(viewOf('d0', 'c0', w.clock.now()))
    for (let i = 0; i < 2000 && w.deposits.held.length === 0; i++) await turn()
    expect(w.deposits.held.length).toBe(1)
    for (let i = 0; i < 10; i++) await turn()
    // the deposit ends: line 0 alone is asked to be pumped in the next turn
    const before = w.lease.busy()
    w.deposits.held.splice(0)[0]?.()
    for (let i = 0; i < 200; i++) await Promise.resolve()
    expect(w.lease.busy()).toBe(before)
    // it closes before that turn runs (the view that closes it publishes at once), then line 1's wire goes down
    const since = counting()
    w.lease.carry([second])
    expect(since().length).toBe(1)
    w.wire(1, 'unreachable')
    await turn()
    expect(since().length).toBe(2)
    expect(w.lease.status.get().carrier).toBe('unreachable')
    expectCurrent(w, [second])
    // without such a change the turn of a closed line publishes nothing
    w.deposits.hold = false
    w.lease.carry([first])
    await rest(w)
    w.lease.reconcile(viewOf('d1', 'c0', w.clock.now()))
    w.lease.carry([])
    const closed = counting()
    await rest(w)
    expect(closed().length).toBe(0)
  }, 60_000)

  it('a change that arrives while the turn runs is published: in that turn or by another', async () => {
    const w = await world(3)
    let fired = 0
    w.onReport = () => {
      if (fired++ === 0) w.wire(2, 'unreachable')
    }
    w.lease.reconcile(viewOf('d0', 'c0', w.clock.now()))
    await rest(w)
    expect(fired).toBeGreaterThan(0)
    expect(w.lease.status.get().carrier).toBe('unreachable')
    expectCurrent(w)
  }, 60_000)

  it('the lease ends with a publish pending: nothing throws, and nothing is published after the end', async () => {
    const errors: unknown[] = []
    const onError = (e: unknown) => void errors.push(e)
    process.on('unhandledRejection', onError)
    try {
      for (const how of ['deactivate', 'stop'] as const) {
        const w = await world(3)
        for (let k = 0; k < 3; k++) await w.inbound(k)
        await rest(w, 3)
        w.wire(1, 'unreachable')
        const ended = counting()
        const stopped = how === 'stop' ? w.lease.stop() : w.lease.deactivate()
        // the end itself publishes, at once
        expect(`${how} ${ended().length}`).toBe(`${how} 1`)
        // collections of the ended lease end now
        for (let k = 0; k < 3; k++) w.end(k)
        await stopped
        for (let i = 0; i < 10; i++) await turn()
        expect(`${how} ${ended().length}`).toBe(`${how} 1`)
        expect(w.lease.status.get().carrier).toBe('idle')
      }
      expect(errors).toEqual([])
    } finally {
      process.off('unhandledRejection', onError)
    }
  }, 60_000)

  it('builds that end after the lease did publish nothing; one that is activated again shows the state of its new generation', async () => {
    const gate = { hold: false, held: [] as (() => void)[] }
    const ackSeam = (a: AckStore): AckStore => ({
      ...a,
      get: async (k) => {
        if (gate.hold) await new Promise<void>((r) => gate.held.push(r))
        return a.get(k)
      },
    })
    const w = await world(0, { ackSeam })
    const contacts = await Promise.all([0, 1, 2].map((k) => contactOf(k)))
    gate.hold = true
    w.lease.carry(contacts)
    for (let i = 0; i < 200 && gate.held.length < 3; i++) await turn()
    expect(gate.held.length).toBe(3)
    w.lease.deactivate()
    const since = counting()
    gate.hold = false
    for (const r of gate.held.splice(0)) r()
    await rest(w)
    expect(since().length).toBe(0)
    w.lease.activate()
    await rest(w)
    expect(Object.values(w.lease.carriage.get().contacts)).toEqual(['routed', 'routed', 'routed'])
    expectCurrent(w, contacts)
  }, 60_000)

  it('a collection that fails at its end neither publishes on its own nor swallows the publish of the others', async () => {
    const w = await world(4)
    for (let k = 0; k < 4; k++) await w.inbound(k)
    await rest(w, 4)
    const real = MediatorCarrierAdapter.prototype.conclude
    let n = 0
    vi.spyOn(MediatorCarrierAdapter.prototype, 'conclude').mockImplementation(function (this: MediatorCarrierAdapter, ...a: Parameters<typeof real>) {
      if (n++ === 0) throw new Error('conclude failed')
      return real.apply(this, a)
    })
    w.ahead.ms += 1000
    const since = counting()
    for (let k = 0; k < 4; k++) w.end(k)
    await rest(w)
    expect(n).toBe(4)
    expect(since().length).toBe(1)
    expect(w.lease.carriage.get().lastReceiveAt).toBe(w.clock.now() + 1000)
    // the only line that ends, and it fails: its end is published as well
    await w.inbound(1)
    await rest(w, 1)
    n = 0
    const alone = counting()
    w.end(1)
    await rest(w)
    expect(alone().length).toBe(1)
  }, 60_000)

  it('a pump that fails in the turn does not swallow the publish the other lines asked for', async () => {
    const errors: unknown[] = []
    const onError = (e: unknown) => void errors.push(e)
    process.on('unhandledRejection', onError)
    try {
      const w = await world(3)
      w.lease.reconcile(viewOf('d0', 'c0', w.clock.now()))
      await rest(w)
      w.onReport = () => {
        throw new Error('the holder threw')
      }
      // the next document's report is owed by a pump turn; the wire of line 2 goes down before that turn
      w.lease.reconcile(viewOf('d1', 'c0', w.clock.now()))
      w.wire(2, 'unreachable')
      await rest(w)
      expect(errors.length).toBeGreaterThan(0)
      expect(w.lease.status.get().carrier).toBe('unreachable')
      w.onReport = () => undefined
      expectCurrent(w)
    } finally {
      process.off('unhandledRejection', onError)
    }
  }, 60_000)

  it('lines built from a view without hints that a later view names are planned again without showing no-hint between', async () => {
    const w = await world(0)
    let release: () => void = () => undefined
    const hinted = await Promise.all([0, 1, 2].map((k) => contactOf(k)))
    seen.hint = new Promise((r) => (release = r))
    w.lease.carry(await Promise.all([0, 1, 2].map((k) => contactOf(k, []))))
    w.lease.carry(hinted)
    const shown = new Set<string>()
    w.lease.carriage.subscribe(() => {
      for (const s of Object.values(w.lease.carriage.get().contacts)) shown.add(s)
    })
    seen.hint = null
    release()
    await rest(w)
    expect(Object.values(w.lease.carriage.get().contacts)).toEqual(['routed', 'routed', 'routed'])
    expect(shown.has('no-hint')).toBe(false)
  }, 60_000)

  it('growth guard: the ack state reads of 30 lines that end together among 60 grow with the number of lines, not with its product with the contacts', async () => {
    const N = 60
    const K = 30
    const w = await world(N)
    for (let k = 0; k < K; k++) await w.inbound(k)
    await rest(w, K)
    const reads = vi.spyOn(MediatorCarrierAdapter.prototype, 'ackState')
    for (let k = 0; k < K; k++) w.end(k)
    await rest(w)
    // one per ended line (its own state to the store) and one per instance for the one publish
    expect(reads.mock.calls.length).toBe(K + N)
  }, 120_000)
})

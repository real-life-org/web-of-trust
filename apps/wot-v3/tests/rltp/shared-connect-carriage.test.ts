// @vitest-environment node
// The shared-connect carriage (src/adapters/rltp/shared-connect-carriage.ts) between two holders of
// the library over the mediator double: the whole ceremony through the wires, the restart of one
// side in the middle (the outbox goes out again), a wire that does not open at first, and the end of
// the wires (the link expired unanswered; the linger after an enactment closed).
import { proposalValidUntil } from '../../src/adapters/rltp/acts'
import { describe, expect, it, vi } from 'vitest'
import { createSharedConnectCarriage, openFailure, SC_LINGER_MS, SC_OWED_MS, SC_RETRY_MIN_MS, type SharedConnectCarriage } from '../../src/adapters/rltp/shared-connect-carriage'
import { openSharedConnectWire } from '../../src/adapters/rltp/shared-connect-wire'
import { mediatorDouble, type MediatorDouble } from '../../harness/mediator-double'
import { virtualClock, type VirtualClock } from '../../src/platform/fake'

// the library itself (the lint rule keeps tests away from a direct import)
type Ev = { type: string; [k: string]: unknown }
type Res = { ok: boolean; code?: string; events?: Ev[] }
type View = { id: string; link: { exp: number }; theirPair: string | null; role: string; status: string; did: string; theirDid: string | null; contactId: string | null; outbox: unknown[]; promptId: string | null; name: string | null; decline: { spent: boolean; message: string | null } | null }
type H = {
  sharedConnectShow(input: object, opts: object): Promise<Res>
  sharedConnectPropose(input: object, opts: object): Promise<Res>
  sharedConnectBack(input: object, opts: object): Promise<Res>
  sharedConnectReceive(doc: unknown, sender: string, when: number): Promise<Res>
  sharedConnect(): Promise<View[]>
  decide(promptId: string, choice: 'accept' | 'decline', opts: object): Promise<Res>
  contacts(): Promise<{ id: string; sharedConnect?: { met: boolean } }[]>
  subscribe(l: (c: { events: Ev[] }) => void): () => void
  close(): Promise<void>
}
const lib = await vi.importActual<{ createHolder(o: object): Promise<H>; seedKeys(seed: Uint8Array): object }>('@real-life/trust-protocol')
const { InMemoryStore } = await vi.importActual<{ InMemoryStore: new () => object }>('@real-life/trust-protocol/testing')

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n))
// a session reads a frame in steps of its own before the wire counts it: a real millisecond per turn
const turn = () => new Promise((r) => setTimeout(r, 1))

interface Side {
  h: H
  carriage: SharedConnectCarriage
  events: Ev[]
  diagnosed: string[]
  /** the next receives of the holder fail (storage) */
  failReceives: number
  /** the wire's sends fail while set (the socket takes nothing) */
  failSends: boolean
  /** wires opened so far */
  opened: number
  /** sends the wires took so far */
  sends: number
  /** the last attempts as the opening's app-db keeps them (they survive a restart) */
  marks: Record<string, number>
  /** a new holder and carriage over the same store and root (the app restarted) */
  restart(): Promise<void>
}

async function side(med: MediatorDouble, clock: VirtualClock): Promise<Side> {
  const store = new InMemoryStore()
  const keys = lib.seedKeys(rand(64))
  const s = { events: [] as Ev[], diagnosed: [] as string[], failReceives: 0, failSends: false, opened: 0, sends: 0, marks: {} } as Side
  const start = async () => {
    const h = await lib.createHolder({ store, keys })
    const carriage = createSharedConnectCarriage({
      open: async (cfg) => {
        const wire = await openSharedConnectWire({ ...cfg, mediatorDid: med.did, clock, net: med.net })
        s.opened++
        return {
          ...wire,
          send: (to, docs) => {
            s.sends++
            return s.failSends ? Promise.reject(new Error('down')) : wire.send(to, docs)
          },
        }
      },
      attempts: { read: async () => s.marks, write: async (next) => void (s.marks = { ...next }) },
      keys: keys as never,
      views: () => h.sharedConnect() as never,
      receive: (doc, sender) => {
        if (s.failReceives > 0) {
          s.failReceives--
          return Promise.reject(new Error('storage'))
        }
        return h.sharedConnectReceive(doc, sender, clock.now()) as never
      },
      now: () => clock.now(),
      setTimer: (at, cb) => clock.setTimer(at, cb),
      diagnose: (code, detail) => void s.diagnosed.push(`${code}:${detail ?? ''}`),
    })
    h.subscribe(({ events }) => {
      s.events.push(...events)
      carriage.events(events as never)
    })
    s.h = h
    s.carriage = carriage
  }
  s.restart = async () => {
    s.carriage.stop()
    await s.h.close()
    await start()
    s.carriage.resume()
  }
  await start()
  return s
}

async function flush(med: MediatorDouble, ...sides: Side[]) {
  for (let calm = 0, rounds = 0; calm < 5; rounds++) {
    if (rounds > 2000) throw new Error('flush: the sides never came to rest')
    await med.settled()
    await turn()
    calm = sides.reduce((n, s) => n + s.carriage.busy(), 0) === 0 ? calm + 1 : 0
  }
}

const RELAYS = (med: MediatorDouble) => [{ kind: 'tsp-mediator', address: med.did }]
let act = 0
const opts = (clock: VirtualClock) => ({ when: clock.now(), actId: `act-${++act}` })
const of = (s: Side, type: string) => s.events.filter((e) => e.type === type)

async function setup() {
  const med = mediatorDouble()
  const clock = virtualClock(Date.parse('2026-11-09T10:00:00Z'), 'UTC')
  const A = await side(med, clock)
  const B = await side(med, clock)
  return { med, clock, A, B }
}

/** A shows, B proposes from the link; the propose is at A, its prompt open */
async function untilPending(x: Awaited<ReturnType<typeof setup>>) {
  const { med, clock, A, B } = x
  const shown = await A.h.sharedConnectShow({ relays: RELAYS(med), name: 'Anton' }, opts(clock))
  expect(shown.ok).toBe(true)
  await flush(med, A, B)
  const link = String(of(A, 'sharedconnect.shown')[0]?.link)
  const prop = await B.h.sharedConnectPropose({ link, relays: RELAYS(med), channel: 'scan', name: 'Bea' }, opts(clock))
  expect(prop.ok).toBe(true)
  await flush(med, A, B)
}

describe('shared-connect carriage', () => {
  it('carries the whole ceremony between two holders: a contact on both sides, both met', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    const pending = of(A, 'sharedconnect.pending')
    expect(pending.map((e) => e.name)).toEqual(['Bea'])
    expect((await A.h.decide(String(pending[0]?.promptId), 'accept', opts(clock))).ok).toBe(true)
    await flush(med, A, B)
    const [vA] = await A.h.sharedConnect()
    const [vB] = await B.h.sharedConnect()
    expect([vA?.status, vB?.status]).toEqual(['complete', 'complete'])
    const cA = await A.h.contacts()
    const cB = await B.h.contacts()
    expect([cA.length, cB.length]).toEqual([1, 1])
    expect([cA[0]?.sharedConnect?.met, cB[0]?.sharedConnect?.met]).toEqual([true, true])
    // the wire's steps are traced; nothing was refused
    expect([...A.diagnosed, ...B.diagnosed].filter((d) => !d.startsWith('shared-connect-wire:'))).toEqual([])
    // the responder (at the inviter's relay) sent everything routed through it, with the reply path in
    // the XRFI; the inviter (at its own carrier) sent direct
    expect(med.direct.filter((d) => d.sender === vB?.did && d.receiver === vA?.did)).toEqual([])
    expect(med.forwarded.filter((f) => f.outer.sender === vB?.did).length).toBeGreaterThanOrEqual(3)
    expect(med.forwarded.every((f) => f.outer.route.includes(String(vA?.did)))).toBe(true)
    expect(med.direct.filter((d) => d.sender === vA?.did && d.receiver === vB?.did).length).toBeGreaterThanOrEqual(2)
    // the enactments closed: the responder's wire stays for the linger; the inviter's while its link lives (a
    // second scanner is answered), then both sockets are gone
    expect(med.sockets.has(String(vA?.did)) && med.sockets.has(String(vB?.did))).toBe(true)
    clock.advance(SC_LINGER_MS + 1000)
    await flush(med, A, B)
    expect([med.sockets.has(String(vA?.did)), med.sockets.has(String(vB?.did))]).toEqual([true, false])
    clock.set(proposalValidUntil(vA!.link) + 1000)
    await flush(med, A, B)
    expect(med.sockets.has(String(vA?.did))).toBe(false)
    A.carriage.stop()
    B.carriage.stop()
  })

  it("a second scanner on a used code is answered while the link lives, also after the inviter's enactment closed and the linger passed", async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    expect((await A.h.decide(String(of(A, 'sharedconnect.pending')[0]?.promptId), 'accept', opts(clock))).ok).toBe(true)
    await flush(med, A, B)
    const [vA] = await A.h.sharedConnect()
    expect(vA?.status).toBe('complete')
    // three minutes later (past the linger, inside the link) a third device scans the same code
    clock.advance(3 * 60_000)
    await flush(med, A, B)
    expect(clock.now()).toBeLessThan(proposalValidUntil(vA!.link))
    const C = await side(med, clock)
    const link = String(of(A, 'sharedconnect.shown')[0]?.link)
    expect((await C.h.sharedConnectPropose({ link, relays: RELAYS(med), channel: 'scan', name: 'Cem' }, opts(clock))).ok).toBe(true)
    await flush(med, A, B, C)
    const [vC] = await C.h.sharedConnect()
    expect(vC?.status).toBe('declined')
    // no person declined: the inviter's library answered that the code was used, and says so
    expect(vC?.decline?.spent).toBe(true)
    // the first enactment is untouched, and nobody else got a contact
    expect((await A.h.sharedConnect()).map((v) => v.status)).toEqual(['complete'])
    expect((await C.h.contacts()).length).toBe(0)
    for (const s of [A, B, C]) s.carriage.stop()
  })

  it('a second scanner that showed its back-code offline while the first request is still open: declined as a used code, its local contact kept', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    // the first request is open: B proposed, A's person has not decided
    await untilPending(x)
    expect(of(A, 'sharedconnect.pending').length).toBe(1)
    // C scans the same code with its camera but cannot send; it shows its proposal back as a code, which opens
    // its contact from A's card in the link
    const C = await side(med, clock)
    C.failSends = true
    const link = String(of(A, 'sharedconnect.shown')[0]?.link)
    expect((await C.h.sharedConnectPropose({ link, relays: RELAYS(med), channel: 'scan', name: 'Cem' }, opts(clock))).ok).toBe(true)
    await flush(med, A, B, C)
    const [vC0] = await C.h.sharedConnect()
    expect((await C.h.sharedConnectBack({ id: vC0?.id }, opts(clock))).ok).toBe(true)
    expect((await C.h.contacts()).length).toBe(1)
    // C is online again: its proposal reaches A, which answers it as a used code; A's open request is untouched
    C.failSends = false
    clock.advance(1000)
    await C.restart()
    for (let i = 0; i < 8 && (await C.h.sharedConnect())[0]?.status === 'open'; i++) {
      clock.advance(1000)
      await flush(med, A, B, C)
    }
    const [vC] = await C.h.sharedConnect()
    expect(vC?.status).toBe('declined')
    expect(vC?.decline?.spent).toBe(true)
    expect(vC?.contactId).not.toBeNull()
    expect((await C.h.contacts()).length).toBe(1)
    const [vA] = await A.h.sharedConnect()
    expect([vA?.status, vA?.promptId !== null]).toEqual(['open', true])
    for (const s of [A, B, C]) s.carriage.stop()
  })

  it('a decline reaches the responder: both enactments end declined, no contact', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    expect((await A.h.decide(String(of(A, 'sharedconnect.pending')[0]?.promptId), 'decline', opts(clock))).ok).toBe(true)
    await flush(med, A, B)
    expect([(await A.h.sharedConnect())[0]?.status, (await B.h.sharedConnect())[0]?.status]).toEqual(['declined', 'declined'])
    expect([(await A.h.contacts()).length, (await B.h.contacts()).length]).toEqual([0, 0])
    A.carriage.stop()
    B.carriage.stop()
  })

  it('a restart of either side in the middle continues from the view: the outbox goes out again', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    // the responder restarts while the inviter has not decided: its wire comes back under the same identity
    const didB = (await B.h.sharedConnect())[0]?.did
    await B.restart()
    await flush(med, A, B)
    expect((await B.h.sharedConnect())[0]?.did).toBe(didB)
    expect(med.sockets.has(String(didB))).toBe(true)
    // the inviter restarts with the prompt open, then the person accepts
    await A.restart()
    await flush(med, A, B)
    const [vA0] = await A.h.sharedConnect()
    expect(vA0?.promptId).not.toBeNull()
    expect((await A.h.decide(String(vA0?.promptId), 'accept', opts(clock))).ok).toBe(true)
    await flush(med, A, B)
    expect([(await A.h.sharedConnect())[0]?.status, (await B.h.sharedConnect())[0]?.status]).toEqual(['complete', 'complete'])
    expect([(await A.h.contacts()).length, (await B.h.contacts()).length]).toEqual([1, 1])
    A.carriage.stop()
    B.carriage.stop()
  })

  it('documents of a commit made while the wire could not open leave once it opens', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    const shown = await A.h.sharedConnectShow({ relays: RELAYS(med) }, opts(clock))
    expect(shown.ok).toBe(true)
    await flush(med, A, B)
    // the responder's mediator handshake fails: the propose is committed, nothing leaves
    med.faults.authDown = true
    const prop = await B.h.sharedConnectPropose({ link: String(of(A, 'sharedconnect.shown')[0]?.link), relays: RELAYS(med), channel: 'scan' }, opts(clock))
    expect(prop.ok).toBe(true)
    await flush(med, A, B)
    expect(of(A, 'sharedconnect.pending').length).toBe(0)
    med.faults.authDown = false
    // the next attempt is on the device clock
    for (let i = 0; i < 8 && of(A, 'sharedconnect.pending').length === 0; i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    expect(of(A, 'sharedconnect.pending').length).toBe(1)
    A.carriage.stop()
    B.carriage.stop()
  })

  it("an inviter's wire ends when its link expired unanswered; a stop closes every wire", async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await A.h.sharedConnectShow({ relays: RELAYS(med), minutes: 1 }, opts(clock))
    await A.h.sharedConnectShow({ relays: RELAYS(med), minutes: 10 }, opts(clock))
    await flush(med, A, B)
    const views = (await A.h.sharedConnect()).sort((a, b) => a.link.exp - b.link.exp)
    expect(views.every((v) => med.sockets.has(v.did))).toBe(true)
    // one minute and the ceremony's clock tolerance later the first link is over
    clock.advance(125_000)
    await flush(med, A, B)
    expect(views.map((v) => med.sockets.has(v.did))).toEqual([false, true])
    A.carriage.stop()
    await flush(med, A, B)
    expect(views.some((v) => med.sockets.has(v.did))).toBe(false)
    B.carriage.stop()
  })

  it('a document the holder could not take is not acknowledged: the mediator delivers it again at the next connect', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    const shown = await A.h.sharedConnectShow({ relays: RELAYS(med), name: 'Anton' }, opts(clock))
    expect(shown.ok).toBe(true)
    await flush(med, A, B)
    A.failReceives = 1
    expect((await B.h.sharedConnectPropose({ link: String(of(A, 'sharedconnect.shown')[0]?.link), relays: RELAYS(med), channel: 'scan' }, opts(clock))).ok).toBe(true)
    await flush(med, A, B)
    expect(of(A, 'sharedconnect.pending').length).toBe(0)
    expect(A.diagnosed.filter((d) => !d.startsWith('shared-connect-wire:'))).toEqual(['shared-connect-refused:not-received'])
    // the inviter's socket drops and comes back: the frame is still at the mediator
    const [vA] = await A.h.sharedConnect()
    med.sockets.get(String(vA?.did))?.close()
    for (let i = 0; i < 8 && of(A, 'sharedconnect.pending').length === 0; i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    expect(of(A, 'sharedconnect.pending').length).toBe(1)
    A.carriage.stop()
    B.carriage.stop()
  })

  it('a proposal nobody decides keeps no socket: both wires end a moment after the code', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    const [vA] = await A.h.sharedConnect()
    const [vB] = await B.h.sharedConnect()
    expect(med.sockets.has(String(vA?.did)) && med.sockets.has(String(vB?.did))).toBe(true)
    // ten minutes of the code, the ceremony's clock tolerance, the linger
    clock.advance(600_000 + 60_000 + SC_LINGER_MS + 5000)
    await flush(med, A, B)
    expect(med.sockets.has(String(vA?.did)) || med.sockets.has(String(vB?.did))).toBe(false)
    A.carriage.stop()
    B.carriage.stop()
  })

  it('a proposal decided while the responder was away past the code\'s end: back, its wire opens once, collects the answer and completes', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    const [vB] = await B.h.sharedConnect()
    // the responder goes away: its socket closes, no new one opens
    med.faults.refuseSockets = true
    med.sockets.get(String(vB?.did))?.close()
    await flush(med, A, B)
    expect(med.sockets.has(String(vB?.did))).toBe(false)
    clock.advance(5 * 60_000)
    await flush(med, A, B)
    // the inviter accepts within the code; the acceptance waits at the relay
    expect((await A.h.decide(String(of(A, 'sharedconnect.pending')[0]?.promptId), 'accept', opts(clock))).ok).toBe(true)
    await flush(med, A, B)
    // long past the code, its tolerance and the linger the responder is back
    clock.advance(40 * 60_000)
    med.faults.refuseSockets = false
    B.carriage.poke()
    for (let i = 0; i < 40 && (await B.h.sharedConnect())[0]?.status !== 'complete'; i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    expect((await B.h.sharedConnect())[0]?.status).toBe('complete')
    for (let i = 0; i < 8 && (await A.h.sharedConnect())[0]?.status !== 'complete'; i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    expect((await A.h.sharedConnect())[0]?.status).toBe('complete')
    A.carriage.stop()
    B.carriage.stop()
  })

  it('a proposal nobody decided, the responder away past the code\'s end: back, an attempt of the linger, then the next ones paced by themselves, without an event', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    const [vB] = await B.h.sharedConnect()
    const id = String(vB?.id)
    med.faults.refuseSockets = true
    med.sockets.get(String(vB?.did))?.close()
    await flush(med, A, B)
    clock.advance(40 * 60_000)
    await flush(med, A, B)
    // a wire that never opened is no attempt
    expect(B.marks[id]).toBeUndefined()
    med.faults.refuseSockets = false
    B.carriage.poke()
    for (let i = 0; i < 40 && !med.sockets.has(String(vB?.did)); i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    expect(med.sockets.has(String(vB?.did))).toBe(true)
    expect(B.marks[id]).toEqual(expect.any(Number))
    clock.advance(SC_LINGER_MS + 5000)
    await flush(med, A, B)
    expect(med.sockets.has(String(vB?.did))).toBe(false)
    // a resume or restart right away does not try again (the pace)
    const opened = B.opened
    B.carriage.resume()
    await B.restart()
    await flush(med, A, B)
    expect(B.opened).toBe(opened)
    // the pace passed: the next attempt opens on its own timer
    clock.advance(45 * 60_000)
    await flush(med, A, B)
    expect(B.opened).toBe(opened + 1)
    A.carriage.stop()
    B.carriage.stop()
  })

  it('an awaited proposal two days past its code: the next attempt, more than a day away, still comes by itself', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    const [vB] = await B.h.sharedConnect()
    med.faults.refuseSockets = true
    med.sockets.get(String(vB?.did))?.close()
    await flush(med, A, B)
    clock.advance(48 * 3_600_000)
    await flush(med, A, B)
    med.faults.refuseSockets = false
    B.carriage.poke()
    for (let i = 0; i < 40 && !med.sockets.has(String(vB?.did)); i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    clock.advance(SC_LINGER_MS + 5000)
    await flush(med, A, B)
    await B.restart()
    await flush(med, A, B)
    const opened = B.opened
    // the pace is the age of the obligation, about two days: no attempt after one day, one after the second
    clock.advance(24 * 3_600_000)
    await flush(med, A, B)
    expect(B.opened).toBe(opened)
    clock.advance(25 * 3_600_000)
    await flush(med, A, B)
    expect(B.opened).toBe(opened + 1)
    A.carriage.stop()
    B.carriage.stop()
  })

  it('an attempt whose answer the holder could not take: the answer stays at the relay and the next paced attempt completes', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    const [vB] = await B.h.sharedConnect()
    med.faults.refuseSockets = true
    med.sockets.get(String(vB?.did))?.close()
    await flush(med, A, B)
    clock.advance(5 * 60_000)
    expect((await A.h.decide(String(of(A, 'sharedconnect.pending')[0]?.promptId), 'accept', opts(clock))).ok).toBe(true)
    await flush(med, A, B)
    clock.advance(40 * 60_000)
    med.faults.refuseSockets = false
    // the first attempt: the holder cannot take anything that arrives in it (storage)
    B.failReceives = 1_000
    B.carriage.poke()
    for (let i = 0; i < 40 && !med.sockets.has(String(vB?.did)); i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    clock.advance(SC_LINGER_MS + 5000)
    await flush(med, A, B)
    expect((await B.h.sharedConnect())[0]?.status).toBe('open')
    expect(med.sockets.has(String(vB?.did))).toBe(false)
    B.failReceives = 0
    // the next attempt, by its timer: the answer comes again and the ceremony completes on both sides
    for (let i = 0; i < 120 && (await B.h.sharedConnect())[0]?.status !== 'complete'; i++) {
      clock.advance(60_000)
      await flush(med, A, B)
    }
    expect((await B.h.sharedConnect())[0]?.status).toBe('complete')
    for (let i = 0; i < 8 && (await A.h.sharedConnect())[0]?.status !== 'complete'; i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    expect((await A.h.sharedConnect())[0]?.status).toBe('complete')
    A.carriage.stop()
    B.carriage.stop()
  })

  it('closed here is not delivered there: the last receipt that never left is tried again at every resume, paced, until the rule ends it', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    expect((await A.h.decide(String(of(A, 'sharedconnect.pending')[0]?.promptId), 'accept', opts(clock))).ok).toBe(true)
    // let the acceptance out, then cut the inviter's sends before its receipt of the responder's issue
    for (let i = 0; i < 200 && (await B.h.sharedConnect())[0]?.theirPair === null; i++) await new Promise((r) => setTimeout(r, 1))
    A.failSends = true
    await flush(med, A, B)
    const [vA] = await A.h.sharedConnect()
    const id = String(vA?.id)
    expect(vA?.status).toBe('complete')
    expect((await B.h.sharedConnect())[0]?.status).toBe('open')
    // the attempt ends with its timeout (a resource), the obligation does not: no attempt counts yet
    expect(A.marks[id]).toBeUndefined()
    clock.advance(SC_LINGER_MS + 5000)
    await flush(med, A, B)
    // a later resume with the socket back: the receipt leaves; the counterpart completes
    A.failSends = false
    clock.advance(SC_RETRY_MIN_MS)
    await A.restart()
    await B.restart()
    for (let i = 0; i < 8 && (await B.h.sharedConnect())[0]?.status !== 'complete'; i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    expect((await B.h.sharedConnect())[0]?.status).toBe('complete')
    // the attempt's time is kept; it says when, not that the counterpart has the receipt
    expect(A.marks[id]).toEqual(expect.any(Number))
    clock.advance(SC_LINGER_MS + 5000)
    await flush(med, A, B)
    expect(med.sockets.has(String(vA?.did))).toBe(false)
    // a resume right away does not try again (the pace); one after the pace does, with a fresh attempt
    const opened = A.opened
    A.carriage.resume()
    await flush(med, A, B)
    expect(A.opened).toBe(opened)
    clock.advance(SC_RETRY_MIN_MS + 1000)
    A.carriage.resume()
    await flush(med, A, B)
    expect(A.opened).toBe(opened + 1)
    expect(med.sockets.has(String(vA?.did))).toBe(true)
    // the explicit end: thirty days after the close no attempt is made any more
    clock.advance(SC_OWED_MS)
    await flush(med, A, B)
    const after = A.opened
    A.carriage.resume()
    await flush(med, A, B)
    expect(A.opened).toBe(after)
    expect(med.sockets.has(String(vA?.did))).toBe(false)
    A.carriage.stop()
    B.carriage.stop()
  })

  it('a frame the mediator took from the socket and refused does not count: the outbox goes again', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    // the mediator refuses the next direct frame of anyone: the inviter's acceptance
    med.faults.refuseNextDirect = 'e.p.test.refused'
    expect((await A.h.decide(String(of(A, 'sharedconnect.pending')[0]?.promptId), 'accept', opts(clock))).ok).toBe(true)
    // the problem report is unpacked off the event loop, outside what the wires count as busy
    for (let i = 0; i < 50 && ![...A.diagnosed, ...B.diagnosed].includes('wire-deposit-refused:direct/e.p.test.refused'); i++) {
      await flush(med, A, B)
      await new Promise((r) => setTimeout(r, 5))
    }
    expect([...A.diagnosed, ...B.diagnosed]).toContain('wire-deposit-refused:direct/e.p.test.refused')
    // the refusal sent the outbox again; both complete, and the mark comes after the linger
    for (let i = 0; i < 8 && !((await A.h.sharedConnect())[0]?.status === 'complete' && (await B.h.sharedConnect())[0]?.status === 'complete'); i++) {
      clock.advance(1000)
      await flush(med, A, B)
    }
    const [vA] = await A.h.sharedConnect()
    expect([vA?.status, (await B.h.sharedConnect())[0]?.status]).toEqual(['complete', 'complete'])
    // the attempt at the complete enactment's receipt is recorded; the inviter's socket ends with the timeout
    // or the end of its link, whichever is later (a second scanner is answered while the link lives)
    expect(A.marks[String(vA?.id)]).toEqual(expect.any(Number))
    clock.set(Math.max(clock.now() + SC_LINGER_MS, proposalValidUntil(vA!.link)) + 5000)
    await flush(med, A, B)
    expect(med.sockets.has(String(vA?.did))).toBe(false)
    A.carriage.stop()
    B.carriage.stop()
  })

  it('a mediator that refuses every frame is asked again paced, not at round-trip speed; once it takes them the ceremony completes', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    med.faults.refuseDirect = true
    const before = A.sends
    expect((await A.h.decide(String(of(A, 'sharedconnect.pending')[0]?.promptId), 'accept', opts(clock))).ok).toBe(true)
    // a minute of refusals, the clock in steps of a second (the problem report is read off the loop)
    for (let i = 0; i < 60; i++) {
      clock.advance(1000)
      await flush(med, A, B)
      await new Promise((r) => setTimeout(r, 3))
    }
    expect(A.diagnosed.filter((d) => d === 'wire-deposit-refused:direct/e.p.direct_delivery.denied').length).toBeGreaterThanOrEqual(2)
    // the first send, then one after 1 s, 5 s, 30 s, 30 s: five at most within the minute
    expect(A.sends - before).toBeLessThanOrEqual(5)
    expect(A.sends - before).toBeGreaterThanOrEqual(3)
    // nothing counted as an attempt
    expect(Object.keys(A.marks)).toEqual([])
    med.faults.refuseDirect = false
    for (let i = 0; i < 40 && (await B.h.sharedConnect())[0]?.status !== 'complete'; i++) {
      clock.advance(1000)
      await flush(med, A, B)
      await new Promise((r) => setTimeout(r, 3))
    }
    expect([(await A.h.sharedConnect())[0]?.status, (await B.h.sharedConnect())[0]?.status]).toEqual(['complete', 'complete'])
    A.carriage.stop()
    B.carriage.stop()
  })

  it('an enactment that closes long after its run began gets its attempt from the close: the receipt leaves without a resume', async () => {
    const x = await setup()
    const { med, clock, A, B } = x
    await untilPending(x)
    // the inviter decides late; both runs are far older than the linger by then
    clock.advance(SC_LINGER_MS * 3)
    expect((await A.h.decide(String(of(A, 'sharedconnect.pending')[0]?.promptId), 'accept', opts(clock))).ok).toBe(true)
    await flush(med, A, B)
    expect([(await A.h.sharedConnect())[0]?.status, (await B.h.sharedConnect())[0]?.status]).toEqual(['complete', 'complete'])
    A.carriage.stop()
    B.carriage.stop()
  })
})

describe('openFailure', () => {
  it('classes the opening failure by its message, the endpoint before the socket, a status never from a port', () => {
    expect(openFailure(new Error('shared-connect: the mediator has no socket endpoint'))).toBe('no-endpoint')
    expect(openFailure(new Error('authenticate: status 403'))).toBe('http-403')
    expect(openFailure(new Error('HTTP 502 from the relay'))).toBe('http-502')
    expect(openFailure(new Error('WebSocket wss://relay.example:443/ws failed'))).toBe('socket')
    expect(openFailure(new Error('did:webvh resolve: not found'))).toBe('resolve')
    expect(openFailure('something else')).toBe('other')
  })
})

// The VTI mediator as the device's carrier (TRANSPORT.md "The VTI mediator"; VTI Mediator Adapter
// Profile 0.29; lib 0.10.0 `./adapters/vti-mediator`). One custody lease per holder opening; while the
// opening is in use, one MediatorCarrierAdapter of the library per carried line, each over a wire of
// its own (one session per line and side, `wire.ts`).
//
//  - A line is a carrier binding of a relationship (`RelationshipView.bindings`, lib 0.52.0): the
//    relationship an enactment opened (`domain`, the key the line's state is kept under) with this
//    side's carrier nonce N of that enactment. A relationship has its own line, on which its new
//    documents are sent (`sends`), and one for every relationship united into it, as long as a key of a
//    tuple opened under it is held: every line is fetched from, so what the counterpart deposited on a
//    line the relationship no longer sends on still arrives.
//  - Carried is a line with exactly one readable delivery hint of the counterpart for C
//    (readDeliveryHints, RLTP-VTI-1225, 1227). Without one it is not carried (RLTP-VTI-1235): its
//    documents stay in the holder's custody, reported awaiting-transport.
//  - A line the view no longer names closes its instance; its ack state stays in the store.
//  - An envelope is handed to the holder with the line it arrived on (`via`); the holder keeps it with
//    what it owes for the document, and the acknowledgement names it in the custody view
//    (`TransportEntry.via`), so that it goes back where the document came from.
//  - reconcile(view) hands each instance the entries of its line: those that name it, and of those
//    that name none the ones of the contacts whose relationship sends on it; the instance hands each
//    one over through the holder (lib reconcile with the holder as the gate and the line) and
//    withdraws what the view no longer names. Reports are read from the instance and passed to the
//    holder when they change, in order per submission.
//  - Frames the wire hands an instance are collected, received by the holder one by one and concluded,
//    except those the holder answered `later` (a transient refusal): they stay unacknowledged. A
//    counterpart's answer to a carried document (`trust-task-error`, `trust-task-next-step`), which the
//    adapter bound and applied, travels in the collection too: its report is recorded at the holder
//    before the conclusion, which acknowledges it (RLTP-VTI-5080); a report the holder could not record
//    keeps the answer unacknowledged, and it comes again.
//  - reconcile hands each instance, beside the custody entries, the holder's `answerable` documents of
//    its contact (accepted, not yet terminal): the adapter binds answers to them across openings
//    (RLTP-VTI-5065, Delivery RLTP-DEL-6150).
//  - The ack state (with the send state) is persisted per line (under its `domain`) in the opening's app-db after
//    every change and when an instance closes, and restored into the next instance; a snapshot the
//    library refuses (fail-closed) leaves the line not carried in this opening.
//  - Time is the opening's holder time on the device clock (#430); the carrier's own tick (advance:
//    attempts, acknowledgements, the switch check) runs every CARRIER_TICK_MS of device time.
//  - A card this device displays with an offer for C has an instance of its own while its challenge
//    runs (TRANSPORT.md "The displayed card's instance", VTI 0.26 §1c, RLTP-VTI-1250 to 1270): an
//    adapter and a wire under the card's connection DID that knows no counterpart. Before its binding
//    a frame reaches the holder only as an envelope sealed to the card's key; once the challenge is
//    recorded (a bundle the holder judged unique or duplicate-known, or the optical capture), the
//    instance binds to the identities the sent card's hint names and becomes the instance of the new
//    relationship's line. It closes when the challenge ends unbound, or when the sent card names no
//    readable hint for C.

import type { CarrierBindingView, ContactView, DeliveryReport, TransportView, Via } from '@real-life/trust-protocol'
import { deliveryHint, MediatorCarrierAdapter, readDeliveryHint, readDeliveryHints, WireError, type AckState, type MediatorWire, type SendMode } from '@real-life/trust-protocol/adapters/vti-mediator'
import type { ReadStore } from '../../port'
import { writableStore } from '../../port'
import type { NetworkPort } from '../../platform/ports'
import { challengeEnd, challengeOpen, DRAIN_LIMIT_MS, numbered, type AckStore, type Carriage, type CarrierOpening, type ContactCarriage, type CustodyLease, type DeviceTimers, type DisplayedCard, type TransportHandlers, type TransportStatus } from './transport'
import { openSharedConnectWire, type SharedConnectWire } from './shared-connect-wire'
import { createVtiWire, type VtiWire, type WireConfig } from './wire'

/** how often (device time) the carrier advances its instances while the opening is in use */
export const CARRIER_TICK_MS = 5000
/** how long (device time) the result of an ended build may stay unpublished while other builds of the
 *  opening still run: a build that hangs must not hide what the others found */
export const CARRIER_BUILT_PUBLISH_MS = 250

export interface MediatorCarrierConfig {
  /** C, the mediator's DID, exactly as configured for this build */
  readonly did: string
  readonly clock: DeviceTimers
  readonly network?: NetworkPort
  /** the network below the wire (tests, harness: the mediator double) */
  readonly net?: WireConfig['net']
  /** tests and the harness: a wire as the adapter instance of a line sees it (fault injection); `key` is
   *  the line's domain (the id of the relationship its enactment opened), or `card:<challenge>` for a
   *  displayed card's instance (the key it was built under, also after its binding) */
  readonly seam?: (wire: VtiWire, key: string) => VtiWire
  /** tests and the harness: the ack store as the carrier sees it (fault injection) */
  readonly ackSeam?: (store: AckStore) => AckStore
}

export interface MediatorCarrier {
  readonly kind: 'mediator'
  readonly carrier: string
  readonly status: ReadStore<TransportStatus>
  lease(): CustodyLease
}

/** a sender for the diagnostics: the method, the first and the last four characters of a did:key
 *  (`did:key:z6Mk…xxxx`), enough to tell senders apart, never the key */
export const shortDid = (did: string): string => {
  const m = /^(did:[a-z0-9]+:)(.+)$/.exec(did)
  if (!m || (m[2] ?? '').length <= 8) return 'did:…'
  const id = m[2] as string
  return `${m[1] as string}${id.slice(0, 4)}…${id.slice(-4)}`
}

const unb64u = (s: string): Uint8Array => {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad)
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}
const td = new TextDecoder()

/** an instance's wire calls in flight, and who waits for the next one to start (`adapterWork`) */
interface WireCalls {
  n: number
  readonly next: Set<() => void>
}
/** what a build hands its wire and its instance: the instance once in place, its wire calls */
interface InstanceRef {
  i?: Instance
  readonly calls: WireCalls
}

interface Instance {
  /** the line it carries, by its domain; null while it is a displayed card's instance not bound yet */
  relId: string | null
  /** this side's N of the line, as the view names it (base64url): with the domain, what the holder is told
   *  an envelope arrived on */
  nonce: string
  /** the displayed card it was opened for, also after its binding; null for one built for a
   *  relationship */
  readonly card: DisplayedCard | null
  /** a card instance whose sent card named no readable hint for C: it closes once the collection
   *  that found it is concluded and its acknowledgement is under way */
  closeAfter: boolean
  /** the contact view named its relationship since it carries it (a card instance bound by its own
   *  bundle is ahead of the view until the next `carry`) */
  viewed: boolean
  readonly adapter: MediatorCarrierAdapter
  readonly wire: VtiWire
  readonly calls: WireCalls
  /** the submissions filed by reconcile, with the last report passed to the holder */
  readonly refs: Map<string, { readonly digest: string; sent: string | null }>
  closed: boolean
  /** the ack state last handed to the store, and the write that carries it */
  persisted: string | null
  written: Promise<void>
  /** the sending mode the store holds: a deposit in another mode waits until it holds that one */
  durableMode: SendMode
  collecting: Promise<void> | null
  collectAgain: boolean
  offState: () => void
}

export function mediatorTransport(cfg: MediatorCarrierConfig): MediatorCarrier {
  const { clock } = cfg
  const C = cfg.did
  const network = () => cfg.network?.current() ?? 'unknown'
  const status = writableStore<TransportStatus>({ network: network(), carrier: 'idle' })
  /** the lease whose opening is in use; only it runs instances */
  let inUse: { refresh(): void } | null = null
  cfg.network?.subscribe(() => inUse?.refresh())

  const lease = (): CustodyLease => {
    let h: TransportHandlers | null = null
    let opening: CarrierOpening | null = null
    let wanted = false
    let stopped = false
    /** one generation per activation: an instance, a build or an answer of an earlier one acts no more */
    let gen = 0
    const instances = new Map<string, Instance>()
    /** every build (a relationship's or a card's) has an identity of its own, a number unique across
     *  generations; its marker below belongs to it: a build that ends removes only a marker that is
     *  still its own (a deactivation clears the markers, the next generation sets its own) */
    let buildSeq = 0
    /** lines whose instance is being built, by the build that marks them */
    const building = new Map<string, number>()
    /** lines found not carried in this generation, and why */
    const uncarried = new Map<string, Exclude<ContactCarriage, 'routed' | 'direct' | 'starting'>>()
    /** a build that failed for a transient reason is planned again on the device clock */
    let rebuild: (() => void) | null = null
    let contacts: readonly ContactView[] = []
    /** the lines the contact view names, by domain (the first binding of a domain in the view's order): set
     *  with the view */
    let lines = new Map<string, CarrierBindingView>()
    /** the lines of each contact (by its id and its aliases): the domains of all bindings of its relationships */
    let linesOf = new Map<string, string[]>()
    /** the cards this device displays with an offer for C (the session's list) */
    let displayed: readonly DisplayedCard[] = []
    /** displayed cards' instances not bound yet, by the card's N */
    const cards = new Map<string, Instance>()
    /** cards whose instance is being built, by N, by the build that marks them */
    const buildingCards = new Map<string, number>()
    /** the end of the earliest running challenge: its instance closes then (RLTP-VTI-1270) */
    let cardTimer: (() => void) | null = null
    /** the drain waits of card instances closing after their last collection (cancelled at the end of
     *  the generation) */
    const drains = new Set<() => void>()
    /** the wires of shared-connect enactments this generation opened (`sharedConnect`) */
    const scWires = new Set<SharedConnectWire>()
    /** digests of entries not carried, reported awaiting-transport once per generation */
    const held = new Set<string>()
    let lastReceiveAt: number | null = null
    const carriage = writableStore<Carriage>({ contacts: {}, open: 0, lastReceiveAt: null })
    let tick: (() => void) | null = null
    const persisting = new Set<Promise<unknown>>()
    /** work of this lease in flight: turns it scheduled, builds, collections, wire calls (tests, harness) */
    let inFlight = 0
    const track = <T>(p: Promise<T>): Promise<T> => {
      inFlight++
      return p.finally(() => inFlight--)
    }

    /** The adapter's own work an act of the lease started, counted in `busy()` until it reaches the wire or
     *  ends: an attempt hashes its carried document off the event loop before the wire is called
     *  (RLTP-VTI-3150), a gap no wire call covers. Once a wire call of the instance starts, that call is
     *  counted itself (`watched`); while one is in flight already, the lease is busy anyway, and the
     *  adapter's work, which may wait for that very call, is not counted twice. Any wire call of the
     *  instance ends the count, also one that is not the attempt's (a quick `ackReceived` while the hash
     *  still runs): a rare window, and `busy()` serves only tests and the harness. */
    const adapterWork = (i: { readonly adapter: MediatorCarrierAdapter; readonly calls: WireCalls }) => {
      if (i.calls.n > 0) return
      let wake: () => void = () => undefined
      const called = new Promise<void>((r) => {
        wake = r
        i.calls.next.add(r)
      })
      void track(Promise.race([i.adapter.settle().catch(() => undefined), called]).finally(() => i.calls.next.delete(wake)))
    }
    const live = () => !stopped && wanted && h !== null && opening !== null && inUse === self
    const acksOf = (o: CarrierOpening): AckStore => (cfg.ackSeam ? cfg.ackSeam(o.acks) : o.acks)
    /** per running build, the answers the holder committed meanwhile: applied when its instance is in
     *  place, before its first advance (two builds of one relationship overlap after a deactivate and
     *  activate: each has its own) */
    const answeredWhileBuilding = new Set<Set<string>>()
    const now = () => opening?.when() ?? clock.now()

    /** the bindings of a contact that send, in the view's order: each relationship's own line */
    const sending = (c: ContactView): CarrierBindingView[] => c.relationships.flatMap((r) => r.bindings.filter((b) => b.sends))
    /** the line that carries a contact's new documents: the first of its relationships' sending lines
     *  (in the view's order) that is not found not carried. Every carried line of a contact reaches the
     *  same counterpart; one of them sends, so a document is never deposited on two routes. The others
     *  still receive. */
    const routes = (): Map<string, string> => {
      const out = new Map<string, string>()
      for (const c of contacts) {
        const b = sending(c).find((x) => !uncarried.has(x.domain))
        if (b) for (const id of [c.id, ...c.aliases]) out.set(id, b.domain)
      }
      return out
    }
    /** The carriage and the status as they stand now, at once: for what happens to the lease as a whole (a
     *  view, the network, an activation, its end). It walks every contact and every instance, so what
     *  happens to one line or instance asks for it with `publishSoon` instead. Each instance's ack state is
     *  read once per publish (`ackState()` copies the whole state): `read` holds the states a pump turn
     *  read already, in the same turn and with nothing between that changes them; the others are read
     *  here. */
    const publish = (read?: ReadonlyMap<Instance, AckState>) => {
      const states = new Map<Instance, AckState>()
      const ackOf = (i: Instance): AckState => {
        let s = states.get(i) ?? read?.get(i)
        if (s === undefined) s = i.adapter.ackState()
        states.set(i, s)
        return s
      }
      const byContact: Record<string, ContactCarriage> = {}
      const route = routes()
      for (const c of contacts) {
        // a contact met without a carrier offer has no N: its card named no hint for this carrier
        if (sending(c).length === 0) {
          for (const id of [c.id, ...c.aliases]) byContact[id] = 'no-hint'
          continue
        }
        // the route's state, or why the contact's own sending line is not carried
        const rel = route.get(c.id) ?? sending(c)[0]?.domain
        const s = rel ? stateOf(rel, ackOf) : 'not-carried'
        for (const id of [c.id, ...c.aliases]) byContact[id] = s
      }
      let open = 0
      for (const i of instances.values()) open += ackOf(i).send?.open.length ?? 0
      carriage.set({ contacts: byContact, open, lastReceiveAt })
      if (inUse === self) {
        const states = [...instances.values(), ...cards.values()].map((i) => i.wire.state())
        const carrier: TransportStatus['carrier'] =
          states.length === 0 ? 'idle' : states.includes('unreachable') ? 'unreachable' : states.includes('connecting') ? 'connecting' : 'connected'
        status.set({ network: network(), carrier })
      }
    }
    /** A relationship build ended (made, not carried, failed, or too late): the carriage is published
     *  (`publishSoon`) once the last running build of the lease ended, not once per build (an opening builds
     *  one instance per carried relationship). While other builds still run, what this one found is published at the latest
     *  CARRIER_BUILT_PUBLISH_MS later, by one timer for all builds that end meanwhile: a build that never
     *  ends hides no other's result, and an opening whose builds end quickly publishes once. */
    let builtTimer: (() => void) | null = null
    const publishBuilt = () => {
      if (building.size === 0) {
        builtTimer?.()
        builtTimer = null
        publishSoon()
        return
      }
      if (builtTimer || !live()) return
      builtTimer = clock.setTimer(clock.now() + CARRIER_BUILT_PUBLISH_MS, () => {
        builtTimer = null
        if (live()) publish()
      })
    }
    /** a displayed card's instance with this line's N is running or being built: it becomes the line's
     *  instance at its binding */
    const cardPending = (relId: string): boolean => {
      const n = lines.get(relId)?.carrierNonce.nonce
      return n !== undefined && (cards.has(n) || buildingCards.has(n))
    }
    const stateOf = (relId: string, ackOf: (i: Instance) => AckState): ContactCarriage => {
      const i = instances.get(relId)
      // the carrier refused direct delivery (RLTP-VTI-3120): recorded in the send state, kept across openings
      if (i) return i.adapter.closed ? 'not-carried' : ackOf(i).send?.directRefusedAt !== undefined ? 'direct-refused' : i.adapter.sendMode
      if (building.has(relId) || cardPending(relId)) return 'starting'
      const why = uncarried.get(relId)
      if (why) return why
      return rebuild ? 'starting' : 'not-carried'
    }

    /** the ack store, one line's reads and writes in the order they were asked for: a read
     *  after a write sees it (a restore never reads behind a close's write, review 435 R1-5) */
    const chains = new Map<string, Promise<unknown>>()
    const inOrder = <T>(relId: string, fn: () => Promise<T>): Promise<T> => {
      const p = (chains.get(relId) ?? Promise.resolve()).then(fn, fn)
      const tail = p.catch(() => undefined)
      chains.set(relId, tail)
      persisting.add(tail)
      void tail.finally(() => {
        persisting.delete(tail)
        if (chains.get(relId) === tail) chains.delete(relId)
      })
      return p
    }
    /** writes asked for per line (every put of its ack state, also a deletion): a build that
     *  read the stored state knows from it whether a write was asked for after its read */
    const puts = new Map<string, number>()
    const putAck = (o: CarrierOpening, relId: string, state: AckState | null): Promise<void> => {
      puts.set(relId, (puts.get(relId) ?? 0) + 1)
      return inOrder(relId, () => acksOf(o).put(relId, state))
    }
    /** The one rule for whether an instance's ack state goes to the store: the state as JSON when it is
     *  not the one last handed to the store (or known to be there), null when it is, or when the
     *  instance keeps nothing (no opening; a card instance before its binding keeps nothing: its frames
     *  are offered again by the mediator until acknowledged, and the holder's receive is idempotent over
     *  the digest). */
    const unsaved = (i: Instance, state: AckState | null): string | null => {
      if (!opening || i.relId === null) return null
      const json = JSON.stringify(state)
      return json === i.persisted ? null : json
    }
    const persist = (i: Instance, state: AckState | null = i.adapter.ackState()): Promise<void> => {
      const o = opening
      const relId = i.relId
      const json = unsaved(i, state)
      if (!o || relId === null || json === null) return i.written
      i.persisted = json
      const mode = state?.send?.mode
      i.written = putAck(o, relId, state).then(
        () => {
          if (mode) i.durableMode = mode
        },
        () => {
          // the next change writes again; a sealed store (lock) is the end of this opening
          i.persisted = null
          o.diagnose('carrier-ack-state-unsaved')
        },
      )
      return i.written
    }

    const close = (i: Instance, forget: boolean) => {
      if (i.closed) return
      i.closed = true
      i.offState()
      // retired: late wire outcomes change nothing, its ack state stays readable for the persist (§6)
      i.adapter.close()
      i.wire.close()
      if (i.relId === null) {
        if (i.card && cards.get(i.card.nonce) === i) cards.delete(i.card.nonce)
        return
      }
      instances.delete(i.relId)
      persist(i, forget ? null : i.adapter.ackState())
    }
    const closeAll = () => {
      for (const i of [...instances.values(), ...cards.values()]) close(i, false)
      for (const w of [...scWires]) w.close()
      scWires.clear()
      building.clear()
      buildingCards.clear()
      builtTimer?.()
      builtTimer = null
      cardTimer?.()
      cardTimer = null
      for (const d of [...drains]) d()
      uncarried.clear()
      held.clear()
      tick?.()
      tick = null
      rebuild?.()
      rebuild = null
      publish()
    }

    /** the latest view names counterpart hints for this line */
    const hintsNamed = (relId: string): boolean => (lines.get(relId)?.counterpartDeliveryHints ?? []).length > 0

    /** the instances this generation should run: build what is missing, close what the view no longer names.
     *  The caller publishes */
    const plan = () => {
      if (!live()) return
      const present = lines
      for (const i of [...instances.values()]) {
        const relId = i.relId ?? ''
        if (present.has(relId)) i.viewed = true
        // a card instance its own bundle bound waits for the view that names its line, while the
        // challenge is open; otherwise a line the view no longer names closes. Its ack state stays: a
        // view that names it again (the same holder, opened again) restores it
        else if (i.viewed || !i.card || !challengeOpen(i.card, now())) close(i, false)
      }
      // displayed cards (RLTP-VTI-1250 to 1270): a recorded challenge binds its instance, an ended or no
      // longer displayed one closes it, a running one without an instance gets one
      const byNonce = new Map<string, CarrierBindingView>()
      for (const rel of present.values()) byNonce.set(rel.carrierNonce.nonce, rel)
      const t = now()
      for (const ci of [...cards.values()]) {
        const card = ci.card as DisplayedCard
        const rel = byNonce.get(card.nonce)
        // recorded, by a bundle at this instance, through another carrier or optically: it binds now,
        // also while a collection of it runs (its later frames then meet the bound counterpart)
        if (rel) bindTo(ci, rel)
        // the holder resolves the challenge `unknown` (1270), or the card is no longer displayed
        else if (!challengeOpen(card, t) || !displayed.some((d) => d.nonce === card.nonce)) close(ci, false)
      }
      // the cards whose instance is bound already (its relationship maybe not in the view yet)
      const bound = new Set([...instances.values()].map((i) => i.card?.nonce).filter((n): n is string => n !== undefined))
      for (const card of displayed) {
        if (!challengeOpen(card, t) || byNonce.has(card.nonce) || bound.has(card.nonce) || cards.has(card.nonce) || buildingCards.has(card.nonce)) continue
        void track(buildCard(card))
      }
      for (const [relId, rel] of present) {
        // a relationship whose counterpart's hints came after it opened (shared-connect without a carrier:
        // the card in a code names none, the issue step brings them, lib 0.22.0) is carried from then on
        if (uncarried.get(relId) === 'no-hint' && (rel.counterpartDeliveryHints ?? []).length > 0) uncarried.delete(relId)
        if (instances.has(relId) || building.has(relId) || uncarried.has(relId)) continue
        // the instance of a displayed card with this N becomes the line's (it binds above, or once its
        // collection or its build ended)
        const n = rel.carrierNonce.nonce
        if (cards.has(n) || buildingCards.has(n)) continue
        void track(build(rel))
      }
      planCardEnd()
      schedule()
    }
    /** planned again by itself (a timer of the lease, the displayed cards): what it changed is shown */
    const replan = () => {
      plan()
      if (live()) publish()
    }

    /** one timer (device clock) to the first instant the library resolves the earliest open challenge
     *  of a card instance `unknown`; then `plan` asks the library's predicate (1270). An instance that
     *  closes after its running collection (`closeAfter`) is not waited for here: its collection ends
     *  it, once, after the drain (no timer at once, again and again) */
    const planCardEnd = () => {
      cardTimer?.()
      cardTimer = null
      const waiting = [...cards.values()].filter((i) => !i.closeAfter)
      if (!live() || waiting.length === 0) return
      const t = now()
      const end = Math.min(...waiting.map((i) => challengeEnd(i.card as DisplayedCard)))
      cardTimer = clock.setTimer(clock.now() + Math.max(0, end - t), () => {
        cardTimer = null
        replan()
      })
    }

    /** The displayed card's challenge is recorded (RLTP-VTI-1260): its instance binds to the identities
     *  the sent card's hint names, never to a frame's sender, and becomes the instance of the new
     *  relationship. Without a readable hint for C the instance closes and the relationship is not
     *  carried (RLTP-VTI-1235). */
    const bindTo = (i: Instance, rel: CarrierBindingView) => {
      if (i.closed || i.relId !== null) return
      const hints = rel.counterpartDeliveryHints ?? []
      const peer = readDeliveryHints(hints, C, { connection: i.wire.connectionDid })
      if (!peer || instances.has(rel.domain)) {
        if (!peer) uncarried.set(rel.domain, hints.length === 0 ? 'no-hint' : 'hint-unreadable')
        if (i.collecting) i.closeAfter = true
        else close(i, false)
        return
      }
      try {
        i.wire.bind({ connectionDid: peer.connectionDid })
      } catch {
        close(i, false)
        return
      }
      cards.delete((i.card as DisplayedCard).nonce)
      i.relId = rel.domain
      // recorded through the view (optically, another carrier): the view names it already; recorded by
      // its own bundle, the view names it at the next carry()
      i.viewed = lines.has(rel.domain)
      instances.set(rel.domain, i)
      persist(i)
      publishSoon()
      schedule()
      // a fresh custody view: the new relationship's documents (the bundle's acknowledgement) go now
      opening?.offer()
    }

    /** the wire of an instance: toward the counterpart the hint names, or (null) a displayed card's,
     *  bound later; a card's refusals, and every refusal of a frame of another TSP version (RLTP-VTI-7140),
     *  name their sender to the diagnostics, shortened, which the error filter keeps */
    const wireOf = async (o: CarrierOpening, nonce: Uint8Array, peer: { connectionDid: string } | null, key: string): Promise<VtiWire> => {
      let wire: VtiWire | null = null
      const made = await createVtiWire({
        rootIkm: o.rootIkm,
        mediatorDid: C,
        nonce,
        ...(peer ? { peerDid: peer.connectionDid } : {}),
        clock,
        network,
        report: (r) => {
          o.diagnose(r.code, (!peer || r.version !== undefined) && r.sender !== undefined ? `${r.detail} sender ${shortDid(r.sender)}` : r.detail)
          // a refusal of direct delivery: the wire's instance advances now, so its adapter records it at
          // receipt (RLTP-VTI-3120, lib 0.9.1); the advance persists the send state and shows the carriage
          if (r.code === 'wire-deposit-refused') soon(() => {
            for (const i of instances.values()) if (i.wire === wire) advance(i)
          })
        },
        // what the adapter acknowledges without delivering (RLTP-VTI-5040, 7160): every identifier shortened
        log: (line) => o.diagnose('carrier-adapter-log', line.replace(/did:[a-z0-9]+:[^\s,;)]+/g, (d) => shortDid(d))),
        ...(cfg.net ? { net: cfg.net } : {}),
      })
      wire = cfg.seam ? cfg.seam(made, key) : made
      return wire
    }

    /** an instance in place: its state watcher, its admission at the mediator (binding README fact 3).
     *  At most one instance per line and per card N: a result for a slot that has an instance
     *  already is closed (adapter and wire, its socket never opened), never set in its place.
     *  `nonce`: this side's N the instance was built under. `stored`: the ack state the store holds for the
     *  line as JSON, when the build read it and no write was asked for since (null otherwise): only a
     *  state that differs from it is written. The caller publishes. */
    const install = (ref: InstanceRef, made: { adapter: MediatorCarrierAdapter; wire: VtiWire }, relId: string | null, card: DisplayedCard | null, nonce: string, stored: string | null = null): Instance | null => {
      const taken =
        relId !== null ? instances.has(relId) : card !== null && (cards.has(card.nonce) || [...instances.values()].some((x) => x.card?.nonce === card.nonce))
      if (taken) {
        made.adapter.close()
        made.wire.close()
        return null
      }
      const i: Instance = {
        relId,
        nonce,
        card,
        closeAfter: false,
        viewed: relId !== null,
        adapter: made.adapter,
        wire: made.wire,
        calls: ref.calls,
        refs: new Map(),
        closed: false,
        persisted: stored,
        written: Promise.resolve(),
        durableMode: made.adapter.sendMode,
        collecting: null,
        collectAgain: false,
        offState: made.wire.onState(() => {
          publishSoon()
          // back on the socket: what waited goes now; down with an expired token: the instance renews it
          if (made.wire.state() === 'connected') advance(i)
          else renew(i)
        }),
      }
      ref.i = i
      if (relId !== null) instances.set(relId, i)
      else if (card) cards.set(card.nonce, i)
      i.adapter.register([], now())
      adapterWork(i)
      persist(i)
      schedule()
      return i
    }

    /** a displayed card's instance (RLTP-VTI-1250): the trio of the card's N, a wire without a
     *  counterpart, no restored state */
    const buildCard = async (card: DisplayedCard) => {
      const o = opening
      const g = gen
      if (!o) return
      const token = ++buildSeq
      buildingCards.set(card.nonce, token)
      const ref: InstanceRef = { calls: { n: 0, next: new Set() } }
      let made: { adapter: MediatorCarrierAdapter; wire: VtiWire } | null = null
      let wire: VtiWire | null = null
      try {
        const nonce = unb64u(card.nonce)
        wire = await wireOf(o, nonce, null, `card:${card.challenge}`)
        made = { adapter: await MediatorCarrierAdapter.create(o.rootIkm, C, nonce, watched(wire, ref)), wire }
      } catch {
        wire?.close()
        if (g === gen && live()) {
          rebuild ??= clock.setTimer(clock.now() + CARRIER_TICK_MS, () => {
            rebuild = null
            replan()
          })
        }
        return
      } finally {
        if (buildingCards.get(card.nonce) === token) buildingCards.delete(card.nonce)
      }
      if (g !== gen || !live() || !challengeOpen(card, now())) {
        made.adapter.close()
        made.wire.close()
        publishSoon()
        return
      }
      // recorded meanwhile (an optical capture): it binds now
      if (install(ref, made, null, card, card.nonce)) plan()
      publish()
    }

    const build = async (line: CarrierBindingView) => {
      const o = opening
      const g = gen
      if (!o) return
      /** the line by its domain: the key of everything kept for it */
      const rel = { id: line.domain, carrierNonce: line.carrierNonce, counterpartDeliveryHints: line.counterpartDeliveryHints }
      const ref: InstanceRef = { calls: { n: 0, next: new Set() } }
      const token = ++buildSeq
      building.set(rel.id, token)
      /** this build still owns its marker in this generation: only then do its findings count */
      const owns = () => g === gen && building.get(rel.id) === token
      const late = new Set<string>()
      answeredWhileBuilding.add(late)
      // shown `starting` by the publish after the plan that started it (`build` runs only from `plan`, whose
      // caller publishes after the builds set their markers)
      let made: { adapter: MediatorCarrierAdapter; wire: VtiWire } | null = null
      /** the stored ack state as JSON, while no write of the relationship was asked for after the read */
      let read: { json: string; puts: number } | null = null
      /** what this build made so far: closed again if the build fails */
      let partial: { adapter?: MediatorCarrierAdapter; wire?: VtiWire } = {}
      try {
        const nonce = unb64u(rel.carrierNonce.nonce)
        const own = readDeliveryHint(await deliveryHint(o.rootIkm, C, nonce), C)
        const peer = own ? readDeliveryHints(rel.counterpartDeliveryHints ?? [], C, { connection: own.connectionDid }) : null
        if (!peer) {
          // no readable hint of the counterpart for C: not carried (RLTP-VTI-1235)
          if (owns()) uncarried.set(rel.id, (rel.counterpartDeliveryHints ?? []).length === 0 ? 'no-hint' : 'hint-unreadable')
          return
        }
        // the writes asked for before the read are behind it in the relationship's order (inOrder)
        const before = puts.get(rel.id) ?? 0
        const stored = (await inOrder(rel.id, () => acksOf(o).get(rel.id))) as AckState | undefined
        if (stored !== undefined) {
          // a stored value that has no JSON form is simply not known: the instance writes its state
          let json: string | undefined
          try {
            json = JSON.stringify(stored)
          } catch {
            json = undefined
          }
          if (json !== undefined) read = { json, puts: before }
        }
        const wire = await wireOf(o, nonce, { connectionDid: peer.connectionDid }, rel.id)
        partial = { wire }
        const at = now()
        let adapter: MediatorCarrierAdapter
        try {
          adapter = await MediatorCarrierAdapter.create(o.rootIkm, C, nonce, watched(wire, ref), stored, stored === undefined ? undefined : at)
        } catch {
          // a snapshot the library refuses is never replaced by a fresh one (fail-closed, profile §4)
          wire.close()
          if (owns()) uncarried.set(rel.id, 'ack-state-refused')
          o.diagnose('carrier-ack-state-refused')
          return
        }
        partial = { wire, adapter }
        // the holder is the truth for answers: every open deposit it answered already (a commit whose
        // ack state write a crash cut off) is answered before the instance's first advance (lib README:
        // answers for documents an earlier adapter deposited, through answered, before the next advance)
        const open = adapter.ackState().send?.open.map((x) => x.digest) ?? []
        if (open.length > 0) for (const d of await o.answered(open)) adapter.answered(d, at)
        made = { adapter, wire }
      } catch {
        partial.adapter?.close()
        partial.wire?.close()
        // a derivation or the store failed: tried again on the device clock, only while this generation
        // runs (nothing of an ended opening stays reachable from the clock, LIFECYCLE.md #428)
        if (g === gen && live()) {
          rebuild ??= clock.setTimer(clock.now() + CARRIER_TICK_MS, () => {
            rebuild = null
            replan()
          })
        }
        return
      } finally {
        const mine = building.get(rel.id) === token
        if (mine) building.delete(rel.id)
        if (!made) {
          answeredWhileBuilding.delete(late)
          // the view this build read had no hints, and a later one (delivered while it ran, when plan()
          // skipped the relationship as being built) names them: planned again on the latest view now, and
          // shown as that plan leaves it
          if (mine && g === gen && live() && uncarried.get(rel.id) === 'no-hint' && hintsNamed(rel.id)) {
            plan()
            publishSoon()
          } else publishBuilt()
        }
      }
      // the answers committed while it was built (lease.answered reached no instance of it yet)
      answeredWhileBuilding.delete(late)
      for (const d of late) made.adapter.answered(d, now())
      // the view names the line no longer, or under another N, since the build began: nothing is installed
      if (g !== gen || !live() || lines.get(rel.id)?.carrierNonce.nonce !== rel.carrierNonce.nonce) {
        made.adapter.close()
        made.wire.close()
        publishBuilt()
        return
      }
      // what the store holds is known only while no write of the line was asked for after the read (a
      // close of an earlier instance): otherwise the state is written
      const stored = read !== null && (puts.get(rel.id) ?? 0) === read.puts ? read.json : null
      const placed = install(ref, made, rel.id, null, rel.carrierNonce.nonce, stored)
      publishBuilt()
      if (!placed) return
      // a fresh custody view for the new instance (RLTP-VTI-6110: only through the holder's view)
      o.offer()
    }

    /** the wire as the instance sees it: a frame it took, or a deposit that ended, wakes the carrier.
     *  `ref` names the instance once it is in place (a card instance keeps it across its binding) */
    /** one wire call of an instance: counted while in flight, and it wakes whoever waits for the next */
    const call = <T>(ref: InstanceRef, fn: () => Promise<T>): Promise<T> => {
      ref.calls.n++
      for (const w of [...ref.calls.next]) w()
      let p: Promise<T>
      try {
        p = fn()
      } catch (e) {
        p = Promise.reject(e)
      }
      return p.finally(() => {
        ref.calls.n--
      })
    }
    const watched = (wire: VtiWire, ref: InstanceRef): MediatorWire => ({
      authChallenge: (did) => call(ref, () => wire.authChallenge(did)),
      authenticate: (a) => track(call(ref, () => wire.authenticate(a))),
      refresh: (t) => track(call(ref, () => wire.refresh(t))),
      keylistUpdate: (t, r) => call(ref, () => wire.keylistUpdate(t, r)),
      deposit: (t, b, m) => {
        // a deposit in a mode the store does not hold yet waits for the write: after a crash the
        // relationship never returns to a mode it already left (RLTP-VTI-3130)
        const i = ref.i
        const p = track(call(ref, () =>
          i && i.durableMode !== m
            ? persist(i).then(() => {
                // the write did not hold the mode: no deposit in it, `later` (rule 1); the next attempt
                // writes again
                if (i.durableMode !== m) throw new WireError('unreachable', 'the send state is not stored')
                return wire.deposit(t, b, m)
              })
            : wire.deposit(t, b, m),
        ))
        const wake = () => pumpSoon(ref.i)
        p.then(wake, wake)
        return p
      },
      ackReceived: (t, q) => track(call(ref, () => wire.ackReceived(t, q))),
      onDeliver: (cb) =>
        wire.onDeliver(async (bytes, sender) => {
          const took = await cb(bytes, sender)
          if (took) soon(() => collect(ref.i))
          return took
        }),
      offline: () => wire.offline(),
      queueEmpty: () => wire.queueEmpty(),
      // the refusal of direct delivery, from the moment the wire received it (RLTP-VTI-3120): the adapter
      // reads it and records it in the send state
      directRefused: () => wire.directRefused(),
      // the counterpart's connection DID, the recipient of every carried document (RLTP-VTI-1240): null
      // while a displayed card's instance is not bound
      counterpart: () => wire.counterpart(),
      log: (line) => wire.log?.(line),
    })
    /** a turn of the event loop later (never time): the adapter applies an outcome after its wire call */
    const soon = (fn: () => void) => void track(new Promise<void>((r) => setTimeout(r, 0)).then(fn))

    /** One filed submission as a pump sees it: `gone` when the adapter no longer has it, its report
     *  when that changed since the last one passed to the holder, null when there is none, it is
     *  unchanged, or the adapter refuses (retired meanwhile). */
    const reportDue = (i: Instance, id: string, ref: { sent: string | null }): 'gone' | { r: DeliveryReport; key: string } | null => {
      let r: DeliveryReport | null
      try {
        if (!i.adapter.has(id)) return 'gone'
        r = i.adapter.report(id)
      } catch {
        return null
      }
      if (r === null) return null
      const key = JSON.stringify(r)
      return key === ref.sent ? null : { r, key }
    }
    /** Whether a pump of the instance passes anything on now: a filed submission gone or with a changed
     *  report, or an ack state that is not the stored one. Nothing else a pump does is seen outside
     *  (`drainTransitions` hands back what the carrier never reads; a late delivery after a failure is
     *  a changed report). The pump turn asks it of every instance it serves. */
    const owes = (i: Instance, state: AckState): boolean => {
      for (const [id, ref] of i.refs) if (reportDue(i, id, ref) !== null) return true
      return unsaved(i, state) !== null
    }
    /** the instance's reports to the holder, each submission's changes in order (TRANSPORT.md rule 6),
     *  and its ack state to the store; `state` is its ack state read in this turn */
    const pump = (i: Instance, state: AckState) => {
      if (!h) return
      for (const [id, ref] of [...i.refs]) {
        const d = reportDue(i, id, ref)
        if (d === null) continue
        if (d === 'gone') {
          i.refs.delete(id)
          continue
        }
        ref.sent = d.key
        h.report(d.r)
        if (d.r.status === 'delivered' || d.r.status === 'failed') i.refs.delete(id)
      }
      try {
        i.adapter.drainTransitions()
      } catch {
        // retired meanwhile
      }
      persist(i, state)
    }
    /** instances whose pump was asked for, in the order first asked; one turn of the event loop serves
     *  every request made before it runs, also those to publish */
    const due = new Set<Instance>()
    let publishDue = false
    let turnAsked = false
    /** The one turn of the lease that passes on what happened to its instances, a turn of the event loop
     *  later (never time: the adapter applies an outcome after its wire call; counted in `busy()`). It
     *  reads the ack state of each instance to pump once, pumps those that owe something, and publishes
     *  once, from the states it read: when it was asked to, or when it served a live instance, as a pump
     *  of each did. The requests are taken before anything is read: one that comes later asks for the next
     *  turn, so no change stays unpublished. A lease not live any more publishes nothing here (its end
     *  published: `closeAll`). */
    const askTurn = () => {
      if (turnAsked) return
      turnAsked = true
      soon(() => {
        turnAsked = false
        const list = [...due]
        due.clear()
        const asked = publishDue
        publishDue = false
        if (!live() || !h) return
        const read = new Map<Instance, AckState>()
        try {
          for (const x of list) {
            if (x.closed) continue
            const state = x.adapter.ackState()
            read.set(x, state)
            if (owes(x, state)) pump(x, state)
          }
        } finally {
          // also when a pump failed: the other lines asked for this publish too
          if (asked || read.size > 0) publish(read)
        }
      })
    }
    const pumpSoon = (i: Instance | undefined) => {
      if (!i) return
      due.add(i)
      askTurn()
    }
    /** Something happened to one line or instance (its collection ended, its wire changed state, it was
     *  bound or built): published by the next turn, once for all that happened before it. Many lines end
     *  their collections together (every tick, every network return), and a publish of each would read
     *  every instance per line. */
    const publishSoon = () => {
      if (!live()) return
      publishDue = true
      askTurn()
    }

    /** the line an instance's frames arrive on, as the holder is told: null while a displayed card's
     *  instance is not bound (its bundle opens the line; what is owed for it goes on the new relationship's
     *  sending line, which is this one) */
    const viaOf = (i: Instance): Via | undefined => (i.relId === null ? undefined : { domain: i.relId, nonce: i.nonce })
    /** frames the wire handed the instance: received by the holder, then concluded but for `later` */
    const collect = (i: Instance | undefined): Promise<void> | void => {
      if (!i || i.closed || !live()) return
      if (i.collecting) {
        i.collectAgain = true
        return i.collecting
      }
      const handlers = h
      const o = opening
      const g = gen
      i.collecting = track((async () => {
        do {
          i.collectAgain = false
          const c = i.adapter.collect(now())
          const keep: string[] = []
          let took = false
          for (const item of c.items) {
            let env: unknown
            try {
              env = JSON.parse(td.decode(item.bytes))
            } catch {
              // not an envelope: concluded, the holder can take nothing from it
              if (i.card) refuseAtCard(i, item.queueId, 'not an envelope')
              continue
            }
            if (i.card) {
              const a = await atCard(i, item.queueId, env, g)
              if (a === 'later') keep.push(item.queueId)
              else if (a === 'taken') took = true
              continue
            }
            const a = handlers && g === gen ? await handlers.envelope(env, viaOf(i)).catch(() => 'later' as const) : 'later'
            if (a === 'later') keep.push(item.queueId)
            else took = true
          }
          // a counterpart's answers the adapter bound and applied (RLTP-VTI-5080): each report is recorded
          // at the holder before the conclusion, which acknowledges the answer at the mediator; a report
          // the holder could not record keeps its answer unacknowledged, and it comes again (the holder's
          // report is idempotent)
          for (const a of c.answers) {
            if (i.closed || g !== gen || !o) return
            try {
              await o.record(a.report)
            } catch {
              keep.push(a.queueId)
            }
          }
          // an answer computed for an ended generation concludes nothing: the frames stay unacknowledged
          if (i.closed || g !== gen) return
          // the reports the collection carried (answered) are applied before its conclude (lib 0.7.0)
          i.adapter.conclude(c, now(), { keep })
          // a bound `indeterminate` (RLTP-VTI-5020, lib 0.10.1) is never a refusal: its report is the
          // submission's unchanged one, recorded and acknowledged with the conclusion like any answer;
          // its diagnosis goes to the diagnostics once it is concluded
          for (const a of c.answers) if (a.diagnosis && !keep.includes(a.queueId)) o?.diagnose('carrier-answer-indeterminate', `retryable ${a.diagnosis.retryable}`)
          adapterWork(i)
          if (took) lastReceiveAt = now()
          persist(i)
          if (i.closeAfter) {
            // the acknowledgement of what it concluded goes out (within the drain limit of device
            // time), then the card's instance closes; the end of the generation cancels the wait
            // (nothing of an ended opening stays reachable from the clock, LIFECYCLE.md #428)
            let cancel: () => void = () => undefined
            try {
              i.adapter.advance(now())
              await Promise.race([
                i.adapter.settle(),
                new Promise<void>((r) => {
                  const stop = clock.setTimer(clock.now() + DRAIN_LIMIT_MS, r)
                  cancel = () => {
                    stop()
                    drains.delete(cancel)
                    r()
                  }
                  drains.add(cancel)
                }),
              ])
            } catch {
              // retired meanwhile
            }
            cancel()
            close(i, false)
            return
          }
        } while (i.collectAgain && !i.closed && g === gen)
      })())
        .catch(() => undefined)
        .finally(() => {
          i.collecting = null
          publishSoon()
        })
      return i.collecting
    }

    /** a frame at a card instance dropped: concluded (acknowledged), logged with its sender, shortened
     *  (RLTP-VTI-1265) */
    const refuseAtCard = (i: Instance, queueId: string, why: string) => {
      const from = i.wire.senderOf(queueId)
      opening?.diagnose('carrier-card-frame-refused', `${why} sender ${from === null ? 'unknown' : shortDid(from)}`)
    }
    /** One frame at a displayed card's instance (RLTP-VTI-1255 to 1265). Before the binding only an
     *  envelope sealed to the card's key reaches the holder; when the holder judged it `unique` or
     *  `duplicate-known` and the challenge is recorded, the instance binds. After the binding a frame
     *  from another sender than the counterpart's connection DID (one that came before the binding)
     *  is dropped; the wire refuses the later ones itself (RLTP-VTI-7140). */
    const atCard = async (i: Instance, queueId: string, env: unknown, g: number): Promise<'taken' | 'later' | 'dropped'> => {
      const o = opening
      const card = i.card as DisplayedCard
      const from = i.wire.senderOf(queueId)
      const bound = i.wire.peer()
      if (bound) {
        if (from !== null && from !== bound.connectionDid) {
          refuseAtCard(i, queueId, 'not the counterpart')
          return 'dropped'
        }
        const a = h && g === gen ? await h.envelope(env, viaOf(i)).catch(() => 'later' as const) : 'later'
        return a === 'later' ? 'later' : 'taken'
      }
      if ((env as { rkid?: unknown } | null)?.rkid !== card.rkid) {
        refuseAtCard(i, queueId, 'not sealed to the card')
        return 'dropped'
      }
      if (!o || !h || g !== gen) return 'later'
      const r = await o.receiveAtCard(env, card).catch(() => ({ answer: 'later' as const, recorded: null }))
      // a transient answer (`concludable` false: rate-limited): the frame stays (1265)
      if (r.answer === 'later') return 'later'
      if (g !== gen || i.closed) return 'taken'
      if (!r.recorded) {
        refuseAtCard(i, queueId, 'not the bundle of the card')
        return 'taken'
      }
      bindTo(i, r.recorded)
      // the frame's sender against the hint: a diagnosis only, never a refusal (1255)
      const peer = i.wire.peer()
      if (from !== null && peer && from !== peer.connectionDid) o.diagnose('carrier-hint-mismatch', `sender ${shortDid(from)}`)
      return 'taken'
    }

    /** a socket down with an expired token: the instance authenticates again through its wire
     *  (`register`, the library's keylist intent; its advance retries it until it lands) */
    const renew = (i: Instance) => {
      if (i.closed || !live() || network() === 'offline' || !i.wire.needsAuth()) return
      try {
        i.adapter.register([], now())
        adapterWork(i)
      } catch {
        // retired meanwhile
      }
    }
    const advance = (i: Instance) => {
      if (i.closed || !live()) return
      try {
        i.adapter.advance(now())
        adapterWork(i)
      } catch {
        return
      }
      pumpSoon(i)
      void collect(i)
    }
    const schedule = () => {
      if (tick || !live() || instances.size + cards.size === 0) return
      tick = clock.setTimer(clock.now() + CARRIER_TICK_MS, () => {
        tick = null
        for (const i of [...instances.values(), ...cards.values()]) {
          renew(i)
          advance(i)
        }
        plan()
        // with the pumps of the instances just advanced
        publishSoon()
      })
    }


    const self: CustodyLease & { refresh(): void } = {
      kind: 'custody',
      carrier: C,
      status,
      carriage,
      start(handlers, o) {
        h = handlers
        opening = o
        if (wanted) self.activate()
      },
      activate() {
        wanted = true
        if (!h || stopped) return
        if (inUse !== self) {
          gen++
          inUse = self
        }
        replan()
      },
      deactivate() {
        wanted = false
        gen++
        closeAll()
        if (inUse === self) {
          inUse = null
          status.set({ network: network(), carrier: 'idle' })
        }
      },
      async stop() {
        self.deactivate()
        stopped = true
        h = null
        // the last ack states reach the store before the opening's app-db closes, within the bound of
        // rule 4 (device time); a write that did not land is a loss the holder's state answers again
        let cancel: () => void = () => undefined
        await Promise.race([Promise.all([...persisting]), new Promise<void>((r) => (cancel = clock.setTimer(clock.now() + DRAIN_LIMIT_MS, r)))])
        cancel()
      },
      async sharedConnect(wcfg) {
        if (!live()) throw new Error('shared-connect: the opening is not in use')
        const g = gen
        const here = () => g === gen && live()
        // the inviter's relay for a responder's wire, this build's carrier for an inviter's
        const wire = await openSharedConnectWire({
          ...wcfg,
          mediatorDid: wcfg.mediatorDid ?? C,
          clock,
          ...(cfg.net ? { net: cfg.net } : {}),
          // a document reaches the opening only in the generation that opened the wire (rule 3); outside
          // it nobody took it: the frame stays unacknowledged at the mediator for the next opening
          onDocument: async (doc, sender) => {
            if (!here()) throw new Error('shared-connect: the opening is not in use')
            // the holder's result goes back to the wire, whose gate learns from it who the counterpart is
            return await wcfg.onDocument(doc, sender)
          },
        })
        if (!here()) {
          wire.close()
          throw new Error('shared-connect: the opening is not in use')
        }
        scWires.add(wire)
        return {
          ...wire,
          close() {
            scWires.delete(wire)
            wire.close()
          },
        }
      },
      reconcile(view: TransportView) {
        if (!live() || !opening || !h) return
        const o = opening
        const handlers = h
        const route = routes()
        // the view's entries by the line that carries them, in the view's order
        // (one pass, not one per instance): an entry that names a line (an acknowledgement, a duplicate's
        // answer: back where the document came from) goes to that one, also where the relationship sends
        // on another by now; every other one goes on the line its contact's relationship sends on
        const byRel = <T extends { readonly recipient: { readonly contactId: string }; readonly via?: Via }>(xs: readonly T[]) => {
          const out = new Map<string, T[]>()
          for (const e of xs) {
            const rel = e.via ? e.via.domain : route.get(e.recipient.contactId)
            if (rel === undefined) continue
            const list = out.get(rel)
            if (list) list.push(e)
            else out.set(rel, [e])
          }
          return out
        }
        const entriesOf = byRel(view.entries)
        // an answer of the counterpart comes on any line of the contact (on the one the document went out
        // on, where the counterpart answers there, also after this side united and sends on another): every
        // line of the contact gets the contact's answerable documents, to bind such an answer
        const answerableOf = new Map<string, NonNullable<TransportView['answerable']>[number][]>()
        for (const e of view.answerable ?? []) {
          for (const d of linesOf.get(e.recipient.contactId) ?? []) {
            const list = answerableOf.get(d)
            if (list) list.push(e)
            else answerableOf.set(d, [e])
          }
        }
        for (const i of instances.values()) {
          if (i.closed) continue
          const entries = (i.relId !== null && entriesOf.get(i.relId)) || []
          // the accepted documents of its line's contact, for binding answers only, also across openings
          // (RLTP-VTI-5065, Delivery RLTP-DEL-6150)
          const answerable = (i.relId !== null && answerableOf.get(i.relId)) || []
          let refs
          try {
            // with the line, the library hands over an entry that names one only where it names this one
            // (domain and N): one that names a line under an N the view no longer has stays in custody
            const line = viaOf(i)
            refs = i.adapter.reconcile({ ...view, entries, answerable }, o.gate, now(), line ? { line } : {})
            adapterWork(i)
          } catch {
            continue
          }
          for (const r of refs) i.refs.set(r.submissionId, { digest: r.digest, sent: null })
          // every reconciled instance is served by the next pump turn, as before; the turn pumps only
          // those that owe something (owes): a reconcile that changed one relationship reports and
          // writes for that one, and publishes once
          pumpSoon(i)
        }
        for (const e of view.entries) {
          const k = e.resend === undefined ? e.digest : `${e.digest}#${e.resend}`
          const rel = e.via ? e.via.domain : route.get(e.recipient.contactId)
          // carried, or its instance is being built (it asks for a fresh view when it runs)
          if ((rel && (instances.has(rel) || building.has(rel) || cardPending(rel))) || held.has(k)) continue
          // not carried (RLTP-VTI-1235): the holder keeps it; awaiting-transport says why it waits
          held.add(k)
          handlers.report({ digest: e.digest, status: 'awaiting-transport', reason: 'transport-unreachable', ...numbered(e) })
        }
      },
      carry(next) {
        contacts = next
        // the first binding of a domain, in the view's order
        const named = new Map<string, CarrierBindingView>()
        for (const c of next) for (const r of c.relationships) for (const b of r.bindings) if (!named.has(b.domain)) named.set(b.domain, b)
        lines = named
        const of = new Map<string, string[]>()
        for (const c of next) {
          const domains = [...new Set(c.relationships.flatMap((r) => r.bindings.map((b) => b.domain)))]
          for (const id of [c.id, ...c.aliases]) of.set(id, domains)
        }
        linesOf = of
        plan()
        publish()
      },
      display(next) {
        displayed = next
        replan()
      },
      answered(digests) {
        const at = now()
        for (const pending of answeredWhileBuilding) for (const d of digests) pending.add(d)
        for (const i of instances.values()) {
          for (const d of digests) {
            try {
              i.adapter.answered(d, at)
            } catch {
              // retired
            }
            for (const [id, ref] of [...i.refs]) if (ref.digest === d) i.refs.delete(id)
          }
          persist(i)
        }
        publish()
      },
      busy: () => inFlight + [...instances.values(), ...cards.values()].reduce((n, i) => n + i.wire.busy(), 0),
      refresh() {
        publish()
        if (network() !== 'online') return
        for (const i of [...instances.values(), ...cards.values()]) {
          i.wire.resume()
          renew(i)
          advance(i)
        }
        plan()
        publishSoon()
      },
    }
    return self
  }

  return { kind: 'mediator', carrier: C, status, lease }
}

// The transport contract (src/adapters/rltp/TRANSPORT.md, rules 1 to 6) against the real carrier: the VTI
// mediator (carrier-mediator.ts), the library's MediatorCarrierAdapter per relationship and the real
// wire (wire.ts), over the mediator double (the live double: real TSP and DIDComm crypto, the network
// below replaced). Two real holders A and B meet with delivery hints and write; a seeded generator runs
// sends both ways, locks, process ends, the network going away and time; each seed arms its cells of
// the matrix, every cell is armed by exactly one seed and must fire:
//   deposit: the wire throws (before the network, or after the frame went out), the answer comes late
//            (after the next step, or after a lock to the next generation), the mediator refuses the
//            routed form (routed-refused: the switch, and no return across openings)
//   auth:    the mediator does not authenticate; the token expired (renewal)
//   socket:  the socket drops (reconnect on the device clock); new sockets are refused for a while
//   network: the device is offline (no attempt, awaiting-transport offline)
//   frame:   a frame comes twice (absorbed)
//   receive: the holder answers rate-limited, or throws (the frame stays, comes again)
//   hint:    the counterpart's card has no hint, or one for another carrier (not carried: custody)
//   chained: a relationship is united into another (its line stays: instance and ack state are kept, nothing new is sent on it)
//   deadline: a mediator that carries no routed frames, 72 h of quiet: the switch (RLTP-VTI-3130)
//   kill:    the process dies (no shutdown: its stores sealed, its network gone) right after the holder
//            committed an answer, right after a routed refusal, with a deposit in flight, or right after
//            a receive before its frame was concluded; then 72 h of quiet on a mediator that carries
//   renewal: a side that only receives, its token expired, its socket drops: it comes back; sockets
//            refused for ten minutes: the reconnects stay within the backoff (device clock)
//   race:    deactivate and activate right after a switch: the restore reads what the close wrote
//   renewal with refused sockets: the token is renewed, the sockets keep failing for five minutes in
//            steps of five seconds: one handshake, the reconnects back off
//   auth offline: the token expired, the device offline for ten minutes: no handshake at all; the
//            mediator refusing every handshake for ten minutes: the attempts back off
//   direct:  after the switch, the mediator refuses handshakes and sockets for ten minutes in steps of
//            five seconds while A writes: the connection DID's attempts back off in mode direct as in
//            routed (one session lifecycle)
//   direct/direct-refused-persists: after the switch, the mediator refuses direct delivery (a problem
//            report e.p.direct_delivery.denied on the connection DID's session); the process dies before the
//            refusal is stored (the next one deposits exactly once more, then it is stored) and after it
//            was stored (the next one restores it: the contact shows it, nothing is deposited, the
//            document waits as a retriable carrier refusal) (RLTP-VTI-3120)
//   kill/switch-write-failed: the switch's write fails, nothing goes in direct, the process
//            dies, the restore is routed again
//   displayed (A shows a card, VTI 0.26 §1c, RLTP-VTI-1250 to 1270): the scanner's bundle arrives over
//            the mediator at the card's instance, A confirms, one scan; a frame of a foreign sender at the
//            card is dropped and acknowledged; a second scanner's bundle never makes a second contact,
//            each way forced: in the same collection as the first (dropped by the carrier), after the
//            binding (refused by the wire), after an optical record (refused by the wire); the instance
//            listens while the holder resolves the challenge open (a bundle of a scanner that was
//            offline arrives after CHALLENGE_MAX_AGE and binds) and closes when it resolves unknown;
//            the process dies with the card on display (the bundle waits, the next process
//            takes it), or between the holder's commit of the bundle and the binding (the next process
//            carries the relationship from its hint)
//   answer:  the counterpart answers A's carried document with the framework (trust-task-error/0.5
//            unsupportedType, trust-task-next-step/0.1) after A's opening ended: the next process binds
//            it through the holder's answerable documents (RLTP-VTI-5065) and the delivery line shows
//            the refusal with its code, or the document held; a held document B's holder acknowledges
//            later is delivered (late ack after held, RLTP-DEL-6140); a report of an answer that throws keeps it
//            unacknowledged until a later collection records it; the process dies between the holder's
//            record of an answer and the conclusion: it comes again, binds again, the report is
//            idempotent, and after the conclusion nothing more comes (RLTP-VTI-5080); the process dies
//            after a next step was recorded (held), concluded and acknowledged at the mediator, before the
//            ack state write that drops the open routed deposit lands: the successor learns the held
//            answer from the holder (`answered`), and 72 h of quiet switch nothing (I7); an indeterminate
//            (trust-task-error/0.6, retryable or not) is never a refusal: the document stays accepted, the
//            line says sent, the answer is acknowledged and its diagnosis noted once (RLTP-VTI-5020)
//   displayed/queue: A shows two cards, two scanners scan one each, the later card first; each
//            confirmation names the card it answers (E9) and the queue asks them in arrival order (2.6),
//            not in the cards' order; the process dies between A's
//            confirmation of the first (the holder committed the counter-step) and its save (the
//            intent's done): the next process completes it, the second is still open and still names
//            its card, the queue holds exactly it; A confirms it; both scanners are mutual
//   instances: overlapping builds of one card across generations (#438): the instance of a card is
//            built in one generation and, its build held, again in the next; the first ends: one
//            instance, one socket of the card's connection DID, none after the end of the opening
// Invariants after every step:
//   I1 a document never leaves A's custody while not final (accepted, delivered, failed);
//   I2 A's holder records accepted only for a document whose deposit the wire resolved, delivered only
//      for one B's holder answered;
//   I3 nothing is deposited while A has no opening in use;
//   I4 nothing is deposited again once A's holder recorded it accepted;
//   I5 a fault never gives a document up: failed only for a frame the mediator lost (deadline cell);
//   I6 after a switch to direct reached the store, nothing of that relationship goes routed
//      again, also after a lock, a process end or a kill;
//   I7 after a kill, a relationship whose documents were answered (delivered, refused, or held by a next
//      step) never switches (72 h of quiet);
//   I8 nothing goes in direct before the store holds that mode for the relationship.
// A killed process runs on as a zombie on the shared clock (its timers fire); its stores are sealed and
// its network is gone, so nothing of it is written or sent.
// At the end (no faults, online): every document of A to B is delivered or (lost) failed; documents to
// a relationship that is not carried stay in custody; no held answer is pending.
// Time is the device clock (#430); a seed replays alike in turns, never in wall time.
import { expect, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { MediatorCarrierAdapter, WireError, wrapSealed } from '@real-life/trust-protocol/adapters/vti-mediator'
import { mlib } from './transport-mediator.lib'
import { rltpHolderHost } from '../../src/adapters/rltp/host'
import { CARRIER_TICK_MS, mediatorTransport, type MediatorCarrier } from '../../src/adapters/rltp/carrier-mediator'
import { memoryCarrier } from '../../src/adapters/rltp/transport'
import { appDbName, holderDbName } from '../../src/adapters/rltp/session'
import { idbHolderStore } from '../../src/adapters/rltp/store-idb'
import { appDbObserver } from '../rltp/app-db-observer'
import { createSealer } from '../../src/adapters/rltp/sealed'
import { decodeCardLink } from '../../src/adapters/rltp/card-link'
import { KV } from '../../src/adapters/rltp/app-data'
import { deriveWireIdentities, peerKeys, type VtiWire } from '../../src/adapters/rltp/wire'
import { diagnosticLog, type DiagnosticLog } from '../../src/adapters/rltp/diagnostics'
import { CHALLENGE_MAX_AGE, challengeEnd } from '../../src/adapters/rltp/transport'
import { shortDid } from '../../src/adapters/rltp/carrier-mediator'
import { pack as tspPack } from '@openvtc/vti-tsp-js'
import type { HolderHandle } from '../../src/adapters/identity/host'
import { fakeEntropy, fakeNetwork, virtualClock } from '../../src/platform/fake'
import { mediatorDouble, phoneNet } from '../../harness/mediator-double'
import { incomingQueue } from '../../src/flows/incoming'

export const CELLS = [
  'deposit/throws',
  'deposit/throws-after-network',
  'deposit/late',
  'deposit/late-old-generation',
  'deposit/routed-refused',
  'auth/down',
  'auth/token-expired',
  'socket/drops',
  'socket/refused',
  'network/offline',
  'frame/double',
  'receive/rate-limited',
  'receive/throws',
  'hint/missing',
  'hint/unreadable',
  'relationship/chained',
  'routed/deadline-switch',
  'kill/after-answer',
  'kill/after-routed-refusal',
  'kill/deposit-in-flight',
  'kill/after-receive',
  'auth/expired-receive-only',
  'socket/reconnect-bounded',
  'ackstate/restore-race',
  'auth/sockets-refused-after-renewal',
  'kill/switch-write-failed',
  'auth/offline-expired',
  'auth/atm-refusing',
  'direct/mediator-unreachable',
  'direct/direct-refused-persists',
  'displayed/bundle-arrives',
  'displayed/foreign-frame',
  'displayed/record-during-collection',
  'displayed/second-scan/same-collection',
  'displayed/second-scan/after-binding',
  'displayed/second-scan/after-optical',
  'displayed/expired',
  'displayed/late-bundle',
  'displayed/queue',
  'kill/displayed-pending',
  'kill/between-commit-and-bind',
  'instances/overlapping-builds',
  'answer/refused-across-openings',
  'answer/held-across-openings',
  'answer/held-then-acknowledged',
  'answer/report-throws',
  'kill/between-record-and-conclude',
  'kill/between-conclude-and-persist',
  'answer/indeterminate-retryable',
  'answer/indeterminate-final',
] as const
export type Cell = (typeof CELLS)[number]
export const visited = new Set<Cell>()

/** the cells each seed arms; together every cell, each once. The deadline cell moves time by 72 h and
 *  runs in a seed of its own, beside cells that do not mind the long jump */
const PLANS: Readonly<Record<number, readonly Cell[]>> = {
  1: ['deposit/throws', 'deposit/late', 'socket/drops'],
  2: ['deposit/throws-after-network', 'deposit/late-old-generation', 'auth/token-expired'],
  3: ['deposit/routed-refused', 'network/offline', 'frame/double'],
  4: ['auth/down', 'receive/rate-limited', 'hint/missing'],
  5: ['socket/refused', 'receive/throws', 'hint/unreadable'],
  6: ['routed/deadline-switch'],
  7: ['kill/after-answer', 'auth/expired-receive-only'],
  8: ['kill/after-routed-refusal', 'socket/reconnect-bounded'],
  9: ['kill/deposit-in-flight', 'ackstate/restore-race', 'instances/overlapping-builds'],
  10: ['kill/after-receive', 'auth/sockets-refused-after-renewal'],
  11: ['kill/switch-write-failed'],
  12: ['auth/offline-expired', 'auth/atm-refusing'],
  13: ['direct/mediator-unreachable'],
  // the displayed card's cells, in seeds of their own, few per seed (a scanner, a kill and a reopening
  // cost real crypto); a seed's file stays within its bound under load (a concurrent build and test run)
  14: ['displayed/bundle-arrives', 'displayed/foreign-frame'],
  15: ['displayed/second-scan/same-collection'],
  16: ['displayed/late-bundle'],
  17: ['displayed/second-scan/after-binding'],
  18: ['displayed/second-scan/after-optical'],
  19: ['kill/displayed-pending'],
  20: ['kill/between-commit-and-bind'],
  21: ['displayed/expired', 'displayed/record-during-collection'],
  // the second part of seed 5 (F, the device it opens, costs real crypto)
  22: ['relationship/chained'],
  // a refusal of direct delivery after the switch, kept across a process end (RLTP-VTI-3120)
  23: ['direct/direct-refused-persists'],
  // the counterpart's framework answers to a carried document (RLTP-VTI-5040 to 5080)
  24: ['answer/refused-across-openings', 'answer/held-across-openings', 'answer/held-then-acknowledged'],
  25: ['answer/report-throws', 'kill/between-record-and-conclude'],
  26: ['kill/between-conclude-and-persist'],
  // an indeterminate of the counterpart (trust-task-error/0.6, RLTP-VTI-5020): never a refusal
  27: ['answer/indeterminate-retryable', 'answer/indeterminate-final'],
  // two cards, two scanners, the queue of incoming confirmations (handshake UX 2.6, E9), a process end
  // between a confirmation and its save
  28: ['displayed/queue'],
}
export const SEEDS_ALL = Object.keys(PLANS).map(Number)
export const forced = (seed: number): readonly Cell[] => PLANS[seed] ?? []
/** a seed replays alike in turns; this is the bound for a hang */
export const SEED_TIMEOUT_MS = 20_000
/** wall time after which a seed that has not ended reports where it stands (what does not rest, in
 *  which step) instead of the bare timeout; it judges nothing, the run's outcome is decided in turns */
const DIAGNOSE_AFTER_MS = SEED_TIMEOUT_MS - 1_500

function rng(seed: number) {
  let a = seed >>> 0 || 1
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T }
}

const T0 = Date.parse('2026-10-20T10:00:00Z')
const HOUR = 3_600_000
const turn = () => new Promise<void>((r) => setTimeout(r, 0))
const sha256hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('')
/** canonical JSON (sorted keys): the bytes a deposit carries are the JCS form of the envelope */
const canon = (v: unknown): string =>
  v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canon).join(',')}]` : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`

/** the seal vector's public test key: a seal to it is a well-formed envelope no card opens */
const FOREIGN_RKID = 'z6LStLK2kxribiLHz6U4vpGfzMtmgc4q5WjR4mvhS6KG1W16'
const b64url = (u8: Uint8Array) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
/** a TSP 1.0 frame `from` → `to` carrying a sealed-envelope/0.1 document (the binding envelope) whose
 *  seal names `rkid`; its ciphertext is random (well-formed, opened by no key) */
async function carriedFrame(from: { did: string; edSecret: Uint8Array }, to: string, rkid: string, at: number) {
  const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n))
  const env = { rkid, epk: b64url(rnd(32)), nonce: b64url(rnd(12)), ciphertext: b64url(rnd(48)) }
  const { bytes } = await wrapSealed(env, { issuer: from.did, recipient: to, since: at })
  return tspPack(bytes, from.did, to, { senderSigningKey: from.edSecret, receiverEncryptionKey: peerKeys(to).encPub })
}

interface CodecState {
  commitSeq?: unknown
  outbox: Record<string, { type: string; envelope?: unknown; recipient: { contactId: string }; history: { status: string; reason?: string }[] }>
}

type Op = 'aSend' | 'bSend' | 'lock' | 'end' | 'offline' | 'online' | 'jump' | 'tick'
const OPS: readonly Op[] = ['aSend', 'aSend', 'bSend', 'bSend', 'lock', 'end', 'offline', 'online', 'online', 'jump', 'tick']

/** where a run stands: the step, and what the last settle round found not at rest */
interface Standing {
  step: string
  waiting: string
  unrest: string
}

/** one seed; a seed that has not ended after DIAGNOSE_AFTER_MS fails with where it stands. A hang that
 *  stops the event loop (a timer that plans itself again for the same instant spins inside
 *  `vc.advance`) reaches neither this report nor the test's timeout: only the job's timeout ends it */
export async function run(seed: number) {
  const standing: Standing = { step: 'setup', waiting: '', unrest: '' }
  let stop = () => {}
  const stuck = new Promise<never>((_, reject) => {
    const t = setTimeout(() => reject(Error(`seed ${seed}: no end after ${DIAGNOSE_AFTER_MS} ms (wall time); step ${standing.step}; waiting for ${standing.waiting || 'nothing'}; last unrest: ${standing.unrest || 'none'}`)), DIAGNOSE_AFTER_MS)
    stop = () => clearTimeout(t)
  })
  try {
    await Promise.race([runSeed(seed, standing), stuck])
  } finally {
    stop()
  }
}

async function runSeed(seed: number, standing: Standing) {
  const r = rng(seed * 7919 + 17)
  const log: string[] = []
  const violations: string[] = []
  mlib.reset()
  mlib.chain = null
  mlib.received.clear()
  mlib.envelopes.clear()
  const vc = virtualClock(T0, 'UTC')
  const med = mediatorDouble(undefined, () => vc.now())
  const other = mediatorDouble('did:example:another-mediator', () => vc.now())
  const netA = fakeNetwork()
  const idb = new IDBFactory()
  const keysA = { rootIkm: new Uint8Array(64).fill(41), dek: new Uint8Array(32).fill(42) }
  const keysB = { rootIkm: new Uint8Array(64).fill(51), dek: new Uint8Array(32).fill(52) }
  const life = new Set<(s: 'active' | 'background') => void>()
  const lifecycle = { onState: (cb: (s: 'active' | 'background') => void) => (life.add(cb), () => void life.delete(cb)) }
  let ent = 1200 + seed * 10
  /** what A's openings in use diagnosed (the displayed cells read their codes) */
  const diagA = diagnosticLog(() => crypto.randomUUID(), 1000)
  const host = (transport: Parameters<typeof rltpHolderHost>[0]['transport'], diagnostics?: DiagnosticLog) =>
    rltpHolderHost({ ceremony: 'card', idb, clock: vc, entropy: fakeEntropy(ent++), transport, writer: { acquire: async () => ({ release: () => {}, exclusive: false }) }, publish: () => {}, emit: () => {}, onCurrent: () => {}, lifecycle, ...(diagnostics ? { diagnostics } : {}) })

  // ── the fault seam on A's wires ────────────────────────────────────────────────────────────────
  const ctx = { inUse: false }
  const armed = new Set<Cell>()
  /** a cell whose effect the step observed */
  const hit = (c: Cell, note = '') => {
    armed.delete(c)
    visited.add(c)
    log.push(`  ! ${c}${note}`)
  }
  const fire = (c: Cell) => {
    if (!armed.delete(c)) return false
    visited.add(c)
    log.push(`  ! ${c}`)
    return true
  }
  /** envelopes (canonical) whose deposit the wire resolved */
  const resolved = new Set<string>()
  /** envelopes the mediator took and lost (routed frames a mediator does not carry) */
  const lost = new Set<string>()
  /** the carried document of each deposit (its id and parties), by the seal it carries (canonical) */
  const carried = new Map<string, { id: string; issuer: string; recipient: string }>()
  /** A's last observed status per envelope */
  const statusOf = new Map<string, string>()
  /** the envelope (canonical) of an outbox entry: its own, or the one the entry was written with (the library drops
   *  the envelope of a star once the document is delivered, lib 0.53.0, and the entry is still judged by it) */
  const textOf = (d: string, o: { envelope?: unknown }): string => {
    const envelope = o.envelope ?? mlib.envelopes.get(d)
    if (envelope === undefined) violations.push(`${d.slice(0, 10)} has no envelope and was never written with one`)
    return canon(envelope)
  }
  /** relationships whose stored send state is direct (read from A's app-db each observation) */
  const switched = new Set<string>()
  /** deposits whose answer the harness holds; `owner`: the session of the opening that made it */
  const holds: { release: () => void; late: boolean; owner: unknown }[] = []
  const deposits: { relId: string; mode: string }[] = []
  /** A's processes; a killed one runs no more code in reality: its deposits fail before the network */
  let proc = 0
  const dead = new Set<number>()
  /** set: the frames A's card instances take are held and handed on together at its release (one
   *  collection for all of them) */
  let holdCard: { frames: (() => Promise<boolean>)[] } | null = null
  const seamOf = (me: number) => (w: VtiWire, relId: string): VtiWire => ({
    ...w,
    onDeliver: relId.startsWith('card:')
      ? (cb) =>
          w.onDeliver((bytes, sender) => {
            const held = holdCard
            if (!held) return cb(bytes, sender)
            return new Promise<boolean>((res) => held.frames.push(() => cb(bytes, sender).then((x) => (res(x), x))))
          })
      : (cb) => w.onDeliver(cb),
    deposit(t, bytes, mode) {
      if (dead.has(me)) return Promise.reject(new WireError('unreachable', 'the process is dead'))
      // the payload is the binding envelope around the carried document; its payload is the seal
      // (RLTP-VTI-3150)
      let text = ''
      try {
        const env = JSON.parse(new TextDecoder().decode(bytes)) as { type?: unknown; document?: { type?: unknown; payload?: unknown } }
        if (env.type !== 'https://trusttasks.org/binding/tsp/0.1/envelope' || env.document?.type !== 'https://real-life.org/trust-tasks/spec/sealed-envelope/0.1') throw Error('not carried')
        text = canon(env.document.payload)
        carried.set(text, env.document as { id: string; issuer: string; recipient: string })
      } catch {
        violations.push('I2: a deposit that is no carried document')
      }
      if (!ctx.inUse) violations.push(`I3: ${relId} deposited while A has no opening in use`)
      const st = statusOf.get(text)
      if (st === 'accepted' || st === 'delivered') violations.push(`I4: deposited again after A recorded it ${st}`)
      if (switched.has(relId) && mode === 'routed') violations.push(`I6: ${relId} went routed after its switch to direct`)
      if (mode === 'direct' && durableModes.get(relId) !== 'direct') violations.push(`I8: ${relId} deposited in direct before the store held that mode`)
      deposits.push({ relId, mode })
      if (fire('deposit/throws')) return Promise.reject(new WireError('unreachable', 'injected'))
      if (mode === 'routed' && (fire('deposit/routed-refused') || fire('kill/after-routed-refusal'))) {
        // the kill comes before the switch reaches the store: the process dies in this very turn
        if (killNow) killNow('after the routed refusal')
        return Promise.reject(new WireError('routed-refused', 'injected'))
      }
      const out = w.deposit(t, bytes, mode).then(() => {
        if (med.faults.dropRouted && mode === 'routed') lost.add(text)
      })
      if (fire('deposit/throws-after-network')) return out.then(() => Promise.reject(new WireError('unreachable', 'injected after the frame went out')))
      if (fire('kill/deposit-in-flight')) {
        // the frame is on its way and its answer held; the process dies before the answer comes
        const flying = out.then(() => void resolved.add(text))
        // its outcome stays held until the release (handled meanwhile: the dead network may refuse it)
        flying.catch(() => undefined)
        if (killNow) killNow('with a deposit in flight')
        return new Promise<void>((res, rej) => holds.push({ late: true, owner: A.current(), release: () => void flying.then(res, rej) }))
      }
      const late = fire('deposit/late-old-generation') ? true : fire('deposit/late') ? false : null
      const done = out.then(() => void resolved.add(text))
      if (late === null) return done
      return new Promise<void>((res, rej) => holds.push({ late, owner: A.current(), release: () => void done.then(res, rej) }))
    },
  })

  // ── the devices ────────────────────────────────────────────────────────────────────────────────
  /** the network of A's process: a kill takes it away with the process */
  let netOfA = phoneNet(med.net)
  /** the sending mode each relationship's stored ack state holds (the writes that landed) */
  const durableModes = new Map<string, string>()
  /** the next ack state writes fail (the switch's write) */
  let failAckWrites = false
  /** kill/between-conclude-and-persist: an ack state write that no longer names `digest` as an open
   *  routed deposit fails while the holder has not recorded the answer, and is held (never lands)
   *  once it has: the process dies before it lands */
  let dropOpen: { readonly digest: string; recorded: boolean; held: number } | null = null
  const namesOpen = (v: unknown, d: string) => ((v as { send?: { open?: { digest: string }[] } } | null)?.send?.open ?? []).some((x) => x.digest === d)
  const ackSeam = (st: { get(k: string): Promise<unknown>; put(k: string, v: unknown): Promise<void> }) => ({
    get: (k: string) => st.get(k),
    put: async (k: string, v: unknown) => {
      if (failAckWrites) throw new Error('injected ack state write failure')
      const g = dropOpen
      if (g && v !== null && !namesOpen(v, g.digest)) {
        if (!g.recorded) throw new Error('injected ack state write failure (before the record)')
        g.held++
        return new Promise<void>(() => undefined)
      }
      await st.put(k, v)
      const mode = (v as { send?: { mode?: string } } | null)?.send?.mode
      if (mode) durableModes.set(k, mode)
      else if (v === null) durableModes.delete(k)
    },
  })
  const carrierOf = (): MediatorCarrier => mediatorTransport({ did: med.did, clock: vc, network: netA, net: netOfA.net, seam: seamOf(++proc), ackSeam })
  /** set while a kill may come from inside a call (the seam, the holder's receive) */
  let killNow: ((why: string) => void) | null = null
  let A = host(carrierOf(), diagA)
  /** B's network: it goes away while the counterpart answers before B's holder sees a document */
  const netOfB = phoneNet(med.net)
  const B = host(mediatorTransport({ did: med.did, clock: vc, net: netOfB.net }))
  // E shows cards without a hint (a carrier that takes documents); D shows a hint for another carrier
  const E = host(memoryCarrier(vc).endpoint('E'))
  const D = host(mediatorTransport({ did: other.did, clock: vc, net: other.net }))
  // F meets A over the same carrier: its relationship is the one the chained cell folds into B's
  const F = host(mediatorTransport({ did: med.did, clock: vc, net: med.net }))
  const open = async (h: typeof A, ns: string, keys: { rootIkm: Uint8Array; dek: Uint8Array }) => {
    mlib.tag = ns
    const o = await h.open(ns, keys)
    if (o.kind !== 'ok') throw Error(`open ${ns}`)
    h.activate?.(o.holder)
    return o.holder
  }
  let ah: HolderHandle = await open(A, 'A', keysA)
  ctx.inUse = true
  const bh = await open(B, 'B', keysB)
  // each seed opens only the other devices its cells meet: a seed's file stays within its bound in the
  // parallel run of the whole suite (the opening and the carrier of a device cost real crypto)
  const plan0 = forced(seed)
  const meets = (...cs: Cell[]) => cs.some((c) => plan0.includes(c))
  const others: [typeof A, HolderHandle, string][] = []
  const openIf = async (on: boolean, h: typeof A, ns: string, fill: number) => {
    if (!on) return
    others.push([h, await open(h, ns, { rootIkm: new Uint8Array(64).fill(fill), dek: new Uint8Array(32).fill(fill + 1) }), ns])
  }
  await openIf(meets('hint/missing'), E, 'E', 61)
  await openIf(meets('hint/unreadable'), D, 'D', 71)
  await openIf(meets('relationship/chained'), F, 'F', 81)
  /** a device that scans a card A displays, met once: opened when a displayed cell needs it, with a
   *  network of its own that can go away (a scanner offline at the scan) */
  let scanners = 0
  const scanner = async () => {
    const net = phoneNet(med.net)
    const port = fakeNetwork()
    const h = host(mediatorTransport({ did: med.did, clock: vc, network: port, net: net.net }))
    const fill = 130 + 2 * ++scanners
    others.push([h, await open(h, `S${scanners}`, { rootIkm: new Uint8Array(64).fill(fill), dek: new Uint8Array(32).fill(fill + 1) }), `S${scanners}`])
    return {
      h,
      online(on: boolean) {
        port.set(on ? 'online' : 'offline')
        net.setOnline(on)
      },
    }
  }
  const sealer = await createSealer(keysA.dek)
  const store = idbHolderStore({ idb, name: holderDbName('A'), sealer, seal: { sealed: false }, uuid: () => crypto.randomUUID() })
  const appA = appDbObserver({ idb, name: appDbName('A'), sealer, seal: { sealed: false } })

  /** the work the harness holds on purpose in A's opening in use: a held deposit and a card frame held
   *  for one collection each keep exactly one unit of A's carrier work open until the harness lets go */
  const heldInA = () => holds.filter((h) => h.owner !== null && h.owner === A.current()).length + (holdCard?.frames.length ?? 0)
  /** every device of the run by name (the scanners and the other counterparts send too) */
  const devices = (): [string, typeof A][] => [['A', A], ['B', B], ...others.map(([h, , ns]): [string, typeof A] => [ns, h])]
  /** until rest, waiting for work, never for a number of turns (the work of a step takes more turns on a
   *  loaded host): no turn of the doubles pending, every device's queue idle, no carrier work in flight
   *  on any device but what the harness holds (on A), and the revisions unchanged. Asynchronous work that
   *  never ends fails the seed with where it stands (run, DIAGNOSE_AFTER_MS) */
  const settle = async () => {
    let last = ''
    let calm = 0
    while (calm < 2) {
      standing.waiting = `the doubles (pending turns: ${med.pending()} and ${other.pending()})`
      await Promise.all([med.settled(), other.settled()])
      for (const [ns, h] of devices()) {
        standing.waiting = `${ns} idle`
        await h.current()?.idle()
      }
      standing.waiting = 'a turn'
      await turn()
      standing.waiting = ''
      // per device: what the harness holds on A is subtracted from A's work only, so a miscount on A is
      // never covered by work on another device
      const held = heldInA()
      const work = devices().map(([ns, h]) => [ns, h.current()?.transportBusy() ?? 0] as const)
      const inA = work[0]?.[1] ?? 0
      if (inA < held) throw Error(`settle: the harness counts ${held} held, A's carrier has ${inA} in flight (seed ${seed})`)
      const busy = inA - held + work.slice(1).reduce((n, [, w]) => n + w, 0)
      const now = JSON.stringify(devices().map(([, h]) => h.current()?.models()?.revision ?? null))
      if (busy > 0 || now !== last) standing.unrest = `transport work ${work.map(([ns, w]) => `${ns} ${w}`).join(', ')} (held on A ${held}); revisions ${now === last ? 'unchanged' : `${last || '-'} -> ${now}`}`
      calm = busy === 0 && now === last ? calm + 1 : 0
      last = now
    }
  }
  const step = async () => {
    vc.advance(CARRIER_TICK_MS)
    for (const cb of life) cb('active')
    await settle()
  }
  const shutdown = async () => {
    ctx.inUse = false
    A.deactivate?.()
    await A.quiesce(ah)
    await A.seal(ah)
    await A.close(ah)
  }
  /** the process dies: no quiesce, no close; its stores are sealed (nothing more is written), its
   *  network is gone (its sockets close, nothing more is sent); the holder's databases stay */
  let killed: string | null = null
  const kill = (why: string) => {
    killed = why
    void A.seal(ah)
    dead.add(proc)
    netOfA.setOnline(false)
    ctx.inUse = false
    log.push(`  (killed ${why})`)
  }
  const afterKill = async () => {
    killed = null
    killNow = null
    mlib.afterReceive = null
    netOfA = phoneNet(med.net)
    A = host(carrierOf(), diagA)
    ah = await open(A, 'A', keysA)
    ctx.inUse = true
    await settle()
  }
  /** I7: 72 h of quiet on a mediator that carries routed frames; a relationship whose documents were
   *  answered stays routed unless its stored send state switched */
  const quiet72 = async () => {
    for (let j = 0; j < 3; j++) await step()
    // the stored send states as they stand now (observe reads them)
    const st = await observe()
    const durable = switched.size > 0
    // a document held by the counterpart's next step is answered (RLTP-VTI-5050): only one accepted and
    // not held is still open
    const unanswered = Object.values(st.outbox).some((o) => {
      const last = o.history.at(-1) as { status?: string; held?: boolean } | undefined
      return o.recipient.contactId === aId && last?.status === 'accepted' && last.held !== true
    })
    for (let j = 0; j < 4; j++) {
      vc.advance(19 * HOUR)
      for (const cb of life) cb('active')
      await settle()
      await step()
    }
    await observe()
    if ((await carriageOf(A))[aId] === 'direct' && !durable && !unanswered) violations.push('I7: the relationship switched after the kill though its documents were answered')
  }
  const reopen = async (fresh: boolean) => {
    if (fresh) A = host(carrierOf(), diagA)
    ah = await open(A, 'A', keysA)
    ctx.inUse = true
    await settle()
  }

  const ledger = new Map<string, string>()
  const FINAL = new Set(['accepted', 'delivered', 'failed'])
  const observe = async (): Promise<CodecState> => {
    const st = (await store.read()).state as unknown as CodecState
    for (const [d, s] of ledger) if (!(d in st.outbox) && !FINAL.has(s)) violations.push(`I1: ${d.slice(0, 10)} left A's custody while ${s}`)
    for (const [d, o] of Object.entries(st.outbox)) {
      const text = textOf(d, o)
      const last = o.history.at(-1)
      if (!last) continue
      ledger.set(d, last.status)
      statusOf.set(text, last.status)
      // accepted is the carrier's report on a deposit it took; delivered is B's acknowledgement, which
      // A's holder verifies itself (a deposit that threw may still have reached B, rule 5)
      if (o.history.some((h) => h.status === 'accepted') && !resolved.has(text)) violations.push(`I2: A records ${d.slice(0, 10)} accepted, no deposit of it resolved`)
      if (last.status === 'delivered' && !mlib.received.has(d)) violations.push(`I2: A records ${d.slice(0, 10)} delivered, its counterpart never answered it`)
      if (last.status === 'failed' && !lost.has(text)) violations.push(`I5: ${d.slice(0, 10)} given up on a fault: ${last.reason}`)
    }
    for (const f of mlib.fired.splice(0)) if (armed.has(f as Cell)) hit(f as Cell, ' (fired)')
    for (const [k, v] of (await appA.readAll()).kv) if (k.startsWith(KV.acks) && (v as { send?: { mode?: string } } | null)?.send?.mode === 'direct') switched.add(k.slice(KV.acks.length))
    return st
  }

  // ── the people ─────────────────────────────────────────────────────────────────────────────────
  type Host = typeof A
  const contacts = (h: Host) => h.current()?.models()?.contacts ?? []
  let k = 0
  /** `shower` shows a card, A scans it; returns A's new contact */
  const aScans = async (shower: Host) => {
    const before = new Set(contacts(A).map((c) => c.id))
    const card = await shower.current()!.intent<{ qr: string }>('showCard', '', `show-${++k}`, {}).done
    if (!card.ok) throw Error(`show ${JSON.stringify(card)}`)
    const done = await A.current()!.intent('confirmCard', '', `scan-${k}`, { card: decodeCardLink(card.value.qr), role: 'displayed' }).done
    if (!done.ok) throw Error(`scan ${JSON.stringify(done)}`)
    await settle()
    return contacts(A).find((c) => !before.has(c.id))?.id ?? ''
  }
  /** A shows a card: its challenge, the card, and the connection DID of its instance (from the N the
   *  show act journaled into the displayed cards) */
  const aShows = async () => {
    knownAtA = new Set(contacts(A).map((x) => x.id))
    const shown = await A.current()!.intent<{ qr: string }>('showCard', '', `show-a-${++k}`, {}).done
    if (!shown.ok) throw Error(`A show ${JSON.stringify(shown)}`)
    const card = decodeCardLink(shown.value.qr) as { challenge: { value: string } }
    const displayed = (await appA.get<Record<string, { nonce: string }>>('kv', KV.displayed)) ?? {}
    const n = displayed[card.challenge.value]?.nonce
    if (!n) throw Error('A show: no displayed card journaled')
    const nonce = Uint8Array.from(atob(n.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (n.length % 4)) % 4)), (c) => c.charCodeAt(0))
    const conn = (await deriveWireIdentities(keysA.rootIkm, med.did, nonce)).conn.did
    return { card, conn }
  }
  /** `scanner` scans a card A shows: its bundle goes over the mediator */
  const scansA = async (scanner: Host, card: unknown) => {
    const done = await scanner.current()!.intent('confirmCard', '', `scan-a-${++k}`, { card, role: 'displayed' }).done
    if (!done.ok) throw Error(`scan of A's card ${JSON.stringify(done)}`)
  }
  /** the contact a displayed card's encounter made at A since the last call (steps until it shows) */
  let knownAtA = new Set<string>()
  const newContact = async (): Promise<string | null> => {
    for (let j = 0; j < 6 && contacts(A).every((x) => knownAtA.has(x.id)); j++) await step()
    const id = contacts(A).find((x) => !knownAtA.has(x.id))?.id ?? null
    knownAtA = new Set(contacts(A).map((x) => x.id))
    if (!id) violations.push('displayed: no contact at A after the scan')
    return id
  }
  /** A confirms `id`; the scanner is mutual and A carries the relationship routed */
  const mutualOver = async (scannerHost: Host, id: string): Promise<boolean> => {
    await aConfirms(id)
    for (let j = 0; j < 3; j++) await step()
    const v = contacts(scannerHost)[0]?.verification
    const carried = (await carriageOf(A))[id]
    if (v === 'mutual' && carried === 'routed') return true
    violations.push(`displayed: the scanner is ${String(v)}, A carries ${String(carried)}`)
    return false
  }
  /** A confirms the contact its card's bundle made (the counter-step) */
  const aConfirms = async (id: string) => {
    const ok = await A.current()!.intent('counterVerify', `c:${id}`, `counter-${id}`, { contactId: id }).done
    if (!ok.ok) throw Error(`A counter ${JSON.stringify(ok)}`)
  }
  let sent = 0
  const send = async (from: Host, to: string) => {
    const n = ++sent
    await from
      .current()
      ?.intent('send', `c:${to}`, `send|m-${n}`, { contactId: to, text: `m-${n}`, draftKey: `m-${n}` })
      .done.catch((e: unknown) => log.push(`  send: ${String(e)}`))
  }

  let aId = ''
  let bId = ''
  /** contacts never carried (no readable hint): their documents stay in custody */
  const uncarried = new Set<string>()
  /** contacts whose relationship was folded into another: what went before is accepted or delivered
   *  (F answers through its displayed card's instance), what came after stays in custody */
  const folded = new Set<string>()
  /** contacts whose carrier refused direct delivery (RLTP-VTI-3120), by phase: the documents sent before
   *  the first refused deposit are delivered; the refused deposits (the mediator dropped them) stay
   *  accepted; everything sent after them stays in custody */
  const refusedDirect = new Set<string>()
  const beforeRefusal = new Set<string>()
  const refusedDeposits = new Set<string>()
  /** the counterpart's framework answer to the carried document of A's outbox entry `d`, as a TSP
   *  1.0 frame from B's connection DID to A's (built as trust-tasks-rs sends it, issuedAt with nine
   *  fractional digits) */
  const answerFrame = async (d: string, kind: 'unsupportedType' | 'next-step' | 'indeterminate' | 'indeterminate-final') => {
    const o = (await observe()).outbox[d]
    const doc = o ? carried.get(textOf(d, o)) : undefined
    if (!doc) throw Error(`answer: no carried document of ${d.slice(0, 10)}`)
    const rels = (await mlib.holders.get('B')?.contacts())?.flatMap((c) => c.relationships) ?? []
    let peer: Awaited<ReturnType<typeof deriveWireIdentities>>['conn'] | null = null
    for (const rel of rels) {
      const n = (rel as { carrierNonce?: { nonce: string } }).carrierNonce?.nonce
      if (!n) continue
      const conn = (await deriveWireIdentities(keysB.rootIkm, med.did, Uint8Array.from(atob(n.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (n.length % 4)) % 4)), (x) => x.charCodeAt(0)))).conn
      if (conn.did === doc.recipient) peer = conn
    }
    if (!peer) throw Error('answer: B has no connection DID the carried document names')
    const inResponseTo = { id: doc.id, typeUri: 'https://real-life.org/trust-tasks/spec/sealed-envelope/0.1' }
    const issuedAt = new Date(vc.now()).toISOString().replace(/\.(\d{3})Z$/, '.$1371028Z')
    const document =
      kind === 'unsupportedType'
        ? { id: `urn:uuid:${crypto.randomUUID()}`, issuedAt, issuer: peer.did, recipient: doc.issuer, threadId: doc.id, type: 'https://trusttasks.org/spec/trust-task-error/0.5', payload: { code: 'unsupportedType', inResponseTo, message: 'no handler for https://real-life.org/trust-tasks/spec/sealed-envelope/0.1', retryable: false } }
        : kind === 'indeterminate' || kind === 'indeterminate-final'
          ? { id: `urn:uuid:${crypto.randomUUID()}`, issuedAt, issuer: peer.did, recipient: doc.issuer, threadId: doc.id, type: 'https://trusttasks.org/spec/trust-task-error/0.6', payload: { code: 'indeterminate', details: { reference: 'schema' }, inResponseTo, message: 'a reference could not be obtained', retryable: kind === 'indeterminate' } }
          : { id: `urn:uuid:${crypto.randomUUID()}`, issuedAt, issuer: peer.did, recipient: doc.issuer, threadId: doc.id, type: 'https://trusttasks.org/spec/trust-task-next-step/0.1', payload: { continuation: 'proceed', expects: [{ typeUri: 'https://trusttasks.org/spec/trust-task-ok/0.1' }], inResponseTo, message: 'sealed-envelope/0.1 understood; waiting' } }
    const bytes = new TextEncoder().encode(canon({ document, type: 'https://trusttasks.org/binding/tsp/0.1/envelope' }))
    const f = await tspPack(bytes, peer.did, doc.issuer, { senderSigningKey: peer.edSecret, receiverEncryptionKey: peerKeys(doc.issuer).encPub })
    return { bytes: f.bytes, to: doc.issuer }
  }
  /** A sends one document the mediator loses (B never answers it with an acknowledgement); its digest */
  const sendLost = async () => {
    const known = new Set(Object.keys((await observe()).outbox))
    med.faults.dropRouted = true
    await send(A, aId)
    await step()
    med.faults.dropRouted = false
    const d = Object.keys((await observe()).outbox).find((x) => !known.has(x))
    if (!d) throw Error('answer: no new document of A')
    return d
  }
  /** the delivery line of A's message `m-<n>` as the port shows it */
  const lineOf = (n: number) => (A.current()?.models()?.conversations.get(`c:${aId}`)?.items ?? []).find((x) => x.kind === 'message' && (x as { text: string }).text === `m-${n}`) as { delivery?: unknown } | undefined
  const statusAt = async (d: string) => (await observe()).outbox[d]?.history.at(-1) as { status: string; reason?: string; code?: string; held?: boolean } | undefined

  try {
    // the encounter with hints, one scan: B shows, A scans, A's bundle reaches B's card instance over the
    // mediator, B confirms (VTI 0.26 §1c)
    standing.step = 'the encounter of A and B'
    aId = await aScans(B)
    for (let i = 0; i < 4 && contacts(B).length === 0; i++) await step()
    bId = contacts(B)[0]?.id ?? ''
    if (!bId) throw Error('setup: the bundle never reached B')
    const ok = await B.current()!.intent('counterVerify', `c:${bId}`, `counter-${bId}`, { contactId: bId }).done
    if (!ok.ok) throw Error('counter')
    for (let i = 0; i < 3; i++) await step()
    if (contacts(A)[0]?.verification !== 'mutual') throw Error(`setup: not mutual (${contacts(A)[0]?.verification})`)

    const plan = forced(seed)
    const at = new Map<number, Cell>()
    plan.forEach((c, i) => at.set(i * 3 + r.int(2), c))
    for (let i = 0; i < Math.max(8, plan.length * 3 + 2); i++) {
      const c = at.get(i)
      let op: Op = r.pick(OPS)
      if (c) {
        armed.add(c)
        netA.set('online')
        op = 'aSend'
      }
      log.push(`${i}: ${op}${c ? ` [${c}]` : ''}`)
      standing.step = `${i}: ${op}${c ? ` [${c}]` : ''}`
      switch (c) {
        case 'deposit/late-old-generation': {
          await send(A, aId)
          await settle()
          if (holds.length === 0) break
          await shutdown()
          await reopen(false)
          for (const h of holds.splice(0)) h.release()
          await settle()
          continue
        }
        case 'deposit/routed-refused': {
          // the refusal switches at once; the send state goes into the app-db and the next process
          // restores it: nothing of the relationship goes routed again (I6)
          await send(A, aId)
          await step()
          await step()
          if ((await carriageOf(A))[aId] !== 'direct') violations.push(`routed-refused: carriage ${String((await carriageOf(A))[aId])}`)
          await shutdown()
          log.push('  (process end)')
          await reopen(true)
          await send(A, aId)
          await step()
          if ((await carriageOf(A))[aId] !== 'direct') violations.push(`routed-refused: back to ${String((await carriageOf(A))[aId])} after a process end`)
          continue
        }
        case 'auth/down': {
          med.faults.authDown = true
          await shutdown()
          await reopen(false)
          await send(A, aId)
          await step()
          if (med.counts.authRefused > 0) hit(c)
          med.faults.authDown = false
          await step()
          continue
        }
        case 'auth/token-expired': {
          const auths = [...med.counts.auths.values()].reduce((a, b) => a + b, 0)
          vc.advance(601_000)
          await send(A, aId)
          await step()
          if ([...med.counts.auths.values()].reduce((a, b) => a + b, 0) > auths) hit(c)
          continue
        }
        case 'socket/drops': {
          const before = med.opened.length
          med.dropAll()
          await settle()
          await send(A, aId)
          await step()
          if (med.opened.length > before) hit(c)
          continue
        }
        case 'socket/refused': {
          med.faults.refuseSockets = true
          med.dropAll()
          await send(A, aId)
          await step()
          await step()
          if (med.counts.socketsRefused > 0) hit(c)
          med.faults.refuseSockets = false
          await step()
          await step()
          continue
        }
        case 'network/offline': {
          netA.set('offline')
          await send(A, aId)
          await step()
          const st = await observe()
          if (Object.values(st.outbox).some((o) => o.history.some((h) => h.status === 'awaiting-transport' && h.reason === 'offline'))) hit(c)
          netA.set('online')
          await step()
          continue
        }
        case 'frame/double': {
          await send(B, bId)
          await step()
          // the last frame of every open socket comes once more: A's and B's instances absorb it
          if ([...med.sockets.keys()].map((did) => med.again(did)).some(Boolean)) hit(c)
          await step()
          continue
        }
        case 'receive/rate-limited':
        case 'receive/throws': {
          mlib.failReceive = c === 'receive/rate-limited' ? 'rate-limited' : 'throws'
          await send(B, bId)
          await step()
          await step()
          continue
        }
        case 'hint/missing':
        case 'hint/unreadable': {
          const id = await aScans(c === 'hint/missing' ? E : D)
          uncarried.add(id)
          await step()
          const st = await observe()
          const bundle = Object.values(st.outbox).find((o) => o.recipient.contactId === id)
          const carriage = A.current() ? (await carriageOf(A))[id] : undefined
          if (carriage === (c === 'hint/missing' ? 'no-hint' : 'hint-unreadable') && bundle && bundle.history.at(-1)?.status === 'awaiting-transport') hit(c)
          else violations.push(`${c}: carriage ${String(carriage)}, bundle ${JSON.stringify(bundle?.history.at(-1))}`)
          continue
        }
        case 'relationship/chained': {
          // a relationship of A's own, carried: F's. The view folds it into B's relationship as a union does:
          // its line stays a binding of that relationship, its ack state stays, new documents go on B's line
          const fId = await aScans(F)
          folded.add(fId)
          await step()
          const before = [...(await appA.readAll()).kv.keys()].filter((x) => x.startsWith(KV.acks))
          if ((await carriageOf(A))[fId] !== 'routed' || before.length !== 2) violations.push(`chained: F not carried before (${JSON.stringify(await carriageOf(A))}, ${before.length} ack states)`)
          mlib.chain = { into: aId, from: fId }
          await send(A, aId)
          await step()
          const after = [...(await appA.readAll()).kv.keys()].filter((x) => x.startsWith(KV.acks))
          if (after.length === 2 && before.every((x) => after.includes(x))) hit(c)
          else violations.push(`chained: ack states before ${before.length}, after ${after.length}`)
          const n = deposits.length
          await send(A, aId)
          await send(A, fId)
          await step()
          if (new Set(deposits.slice(n).map((d) => d.relId)).size > 1) violations.push('chained: documents were deposited on both lines of the united relationship')
          if ((await carriageOf(A))[aId] === undefined) violations.push('chained: the chain is no longer carried')
          continue
        }
        case 'kill/after-answer': {
          // the holder commits B's acknowledgement of A's document; the process dies before the
          // carrier writes that the deposit was answered
          killNow = kill
          mlib.afterReceive = (r) => {
            if (killed || !r.events?.some((e) => e.type === 'delivery.status' && e.status === 'delivered')) return
            mlib.afterReceive = null
            hit(c)
            kill('after the holder committed an answer')
          }
          await send(A, aId)
          for (let j = 0; j < 4 && !killed; j++) await step()
          if (!killed) violations.push('kill/after-answer: no answer came')
          await afterKill()
          await quiet72()
          continue
        }
        case 'kill/after-routed-refusal':
        case 'kill/deposit-in-flight': {
          killNow = kill
          await send(A, aId)
          for (let j = 0; j < 4 && !killed; j++) await step()
          if (!killed) violations.push(`${c}: the deposit never came`)
          await afterKill()
          for (const h of holds.splice(0)) h.release()
          await quiet72()
          continue
        }
        case 'kill/after-receive': {
          // A's holder takes B's message; the process dies before the frame was concluded and acked:
          // the mediator offers it again, the holder absorbs it, it shows once
          killNow = kill
          mlib.afterReceive = (r) => {
            if (killed || r.disposition !== 'unique' || !r.events?.some((e) => e.type === 'message.received')) return
            mlib.afterReceive = null
            hit(c)
            kill('after a receive, before its conclusion')
          }
          await send(B, bId)
          for (let j = 0; j < 4 && !killed; j++) await step()
          if (!killed) violations.push('kill/after-receive: no message came')
          await afterKill()
          for (let j = 0; j < 3; j++) await step()
          const texts = (A.current()?.models()?.conversations.get(`c:${aId}`)?.items ?? []).filter((x) => x.kind === 'message').map((x) => (x as { text: string }).text)
          if (new Set(texts).size !== texts.length) violations.push(`kill/after-receive: a message shows twice (${texts.length})`)
          await quiet72()
          continue
        }
        case 'auth/expired-receive-only': {
          // nothing of A to send; its token expires and its socket drops: B's message still arrives
          for (let j = 0; j < 2; j++) await step()
          vc.advance(601_000)
          med.dropAll()
          await settle()
          const before = sent
          await send(B, bId)
          for (let j = 0; j < 4; j++) await step()
          const texts = (A.current()?.models()?.conversations.get(`c:${aId}`)?.items ?? []).filter((x) => x.kind === 'message').map((x) => (x as { text: string }).text)
          if (texts.includes(`m-${before + 1}`)) hit(c)
          else violations.push(`auth/expired-receive-only: B's message never reached A (${med.counts.expiredRefused} upgrades with an expired token)`)
          if (med.counts.expiredRefused > 0) violations.push(`auth/expired-receive-only: ${med.counts.expiredRefused} upgrades tried with an expired token`)
          continue
        }
        case 'socket/reconnect-bounded': {
          // ten minutes without sockets, in steps of device time: the reconnects follow the backoff
          med.faults.refuseSockets = true
          med.dropAll()
          const tries = med.counts.socketsRefused
          for (let j = 0; j < 20; j++) {
            vc.advance(30_000)
            await settle()
          }
          const made = med.counts.socketsRefused - tries
          // two sides; per side from 50 ms doubling to 30 s, then one per 30 s: about 10 + 20, plus the
          // carrier's renewals; the bound is twice that
          if (made === 0 || made > 2 * 2 * 30) violations.push(`socket/reconnect-bounded: ${made} socket attempts in 10 min`)
          else hit(c, ` ${made} attempts`)
          med.faults.refuseSockets = false
          for (let j = 0; j < 3; j++) await step()
          await send(A, aId)
          for (let j = 0; j < 3; j++) await step()
          continue
        }
        case 'ackstate/restore-race': {
          // the switch, then at once a new generation of the same opening: its restore reads what the
          // close of the old one wrote, never an older state
          armed.add('deposit/routed-refused')
          await send(A, aId)
          await settle()
          armed.delete('deposit/routed-refused')
          A.deactivate?.()
          A.activate?.(ah)
          await settle()
          await step()
          if ((await carriageOf(A))[aId] === 'direct') hit(c)
          else violations.push(`restore-race: carriage ${String((await carriageOf(A))[aId])} after the new generation`)
          continue
        }
        case 'auth/sockets-refused-after-renewal': {
          // the token expires and every socket is refused: the renewal succeeds once, the sockets back
          // off; five minutes in steps of five seconds (the carrier's tick) show every handshake
          for (let j = 0; j < 2; j++) await step()
          vc.advance(601_000)
          med.faults.refuseSockets = true
          med.dropAll()
          await settle()
          const auths = () => [...med.counts.auths.values()].reduce((a, b) => a + b, 0)
          const before = auths()
          for (let j = 0; j < 60; j++) {
            vc.advance(5000)
            await settle()
          }
          const made = auths() - before
          // A and B, one renewal each, a second one at most where a renewal raced the drop
          if (made > 4) violations.push(`renewal with refused sockets: ${made} handshakes in 5 min`)
          else hit(c, ` ${made} handshakes`)
          med.faults.refuseSockets = false
          for (let j = 0; j < 8; j++) await step()
          const n = sent
          await send(B, bId)
          for (let j = 0; j < 4; j++) await step()
          const texts = (A.current()?.models()?.conversations.get(`c:${aId}`)?.items ?? []).filter((x) => x.kind === 'message').map((x) => (x as { text: string }).text)
          if (!texts.includes(`m-${n + 1}`)) violations.push('renewal with refused sockets: B\'s message never reached A after the sockets came back')
          continue
        }
        case 'kill/switch-write-failed': {
          // the mediator refuses the routed form, the switch's write fails: nothing goes in
          // direct (I8); the process dies; the restore is routed and carries again
          failAckWrites = true
          armed.add('deposit/routed-refused')
          await send(A, aId)
          for (let j = 0; j < 3; j++) await step()
          armed.delete('deposit/routed-refused')
          if ((await carriageOf(A))[aId] === 'direct') hit(c)
          else violations.push(`kill/switch-write-failed: carriage ${String((await carriageOf(A))[aId])} after the refusal`)
          kill('with the switch not stored')
          failAckWrites = false
          await afterKill()
          if ((await carriageOf(A))[aId] !== 'routed') violations.push(`kill/switch-write-failed: restored ${String((await carriageOf(A))[aId])}`)
          await quiet72()
          continue
        }
        case 'auth/offline-expired':
        case 'auth/atm-refusing': {
          // ten minutes in steps of five seconds (the carrier's tick): offline no handshake; refused,
          // the handshakes back off on the device clock (from 50 ms doubling to 30 s per wire)
          for (let j = 0; j < 2; j++) await step()
          vc.advance(601_000)
          if (c === 'auth/offline-expired') netA.set('offline')
          else med.faults.authDown = true
          netOfA.drop()
          await settle()
          // A's HTTP requests (each handshake is two: challenge and answer)
          const a0 = netOfA.requests()
          for (let j = 0; j < 120; j++) {
            vc.advance(5000)
            await settle()
          }
          const made = netOfA.requests() - a0
          netA.set('online')
          med.faults.authDown = false
          // offline: none; refused: within the backoff (from 50 ms doubling to 30 s: about 10 + 20 tries
          // in 10 min, each up to two requests)
          const bound = c === 'auth/offline-expired' ? 0 : 2 * (10 + 20)
          if (made > bound) violations.push(`${c}: ${made} requests of A in 10 min`)
          else hit(c, ` ${made} requests`)
          for (let j = 0; j < 8; j++) await step()
          const n = sent
          await send(B, bId)
          for (let j = 0; j < 4; j++) await step()
          const texts = (A.current()?.models()?.conversations.get(`c:${aId}`)?.items ?? []).filter((x) => x.kind === 'message').map((x) => (x as { text: string }).text)
          if (!texts.includes(`m-${n + 1}`)) violations.push(`${c}: B's message never reached A afterwards`)
          continue
        }
        case 'direct/direct-refused-persists': {
          // both branches of the process end, in the one order the refusal allows (once stored, it stays):
          // (1) the process dies after the report arrived and before the send state with the refusal was
          // stored: the next process deposits exactly once more, the mediator refuses again, and this time
          // the refusal is stored; (2) the process dies after it was stored: the next process deposits
          // nothing, its document waits (RLTP-VTI-3120). The seed draws how long the second process runs
          // on after storing before it dies.
          const refused = () => med.dropped.filter((d) => d.why === 'e.p.direct_delivery.denied').length
          const reported = () => diagA.list().filter((e) => e.code === 'wire-deposit-refused').length
          /** steps until the condition holds; each step settles on work (#445) */
          const until = async (ok: () => Promise<boolean> | boolean, max = 6) => {
            for (let j = 0; j < max && !(await ok()); j++) await step()
            return ok()
          }
          const storedRefusal = async () => {
            for (const [k, v] of (await appA.readAll()).kv) if (k.startsWith(KV.acks) && (v as { send?: { directRefusedAt?: number } } | null)?.send?.directRefusedAt !== undefined) return true
            return false
          }
          // the switch first (a refusal of the routed form)
          armed.add('deposit/routed-refused')
          await send(A, aId)
          for (let j = 0; j < 3; j++) await step()
          armed.delete('deposit/routed-refused')
          if ((await carriageOf(A))[aId] !== 'direct') violations.push(`direct-refused: carriage ${String((await carriageOf(A))[aId])} after the switch`)
          med.faults.refuseDirect = true
          refusedDirect.add(aId)
          for (const d of Object.keys((await observe()).outbox)) beforeRefusal.add(d)
          /** the documents of A sent by `fn`, by digest */
          const sentBy = async (fn: () => Promise<void>) => {
            const known = new Set(Object.keys((await observe()).outbox))
            await fn()
            return Object.entries((await observe()).outbox).filter(([d, o]) => !known.has(d) && o.recipient.contactId === aId).map(([d]) => d)
          }
          // (1) the report arrives, its send state is never stored: the process dies before
          failAckWrites = true
          const r0 = reported()
          for (const d of await sentBy(() => send(A, aId))) refusedDeposits.add(d)
          if (!(await until(() => reported() > r0))) violations.push('direct-refused: no report of the refusal')
          if (await storedRefusal()) violations.push('direct-refused: the refusal was stored though the writes failed')
          kill('after the refusal of direct delivery, before it was stored')
          failAckWrites = false
          await afterKill()
          if ((await carriageOf(A))[aId] !== 'direct') violations.push(`direct-refused (1): restored ${String((await carriageOf(A))[aId])}`)
          const n1 = refused()
          for (const d of await sentBy(() => send(A, aId))) refusedDeposits.add(d)
          await until(async () => (await carriageOf(A))[aId] === 'direct-refused' && (await storedRefusal()))
          // exactly one more deposit, refused, and now stored
          if (refused() !== n1 + 1) violations.push(`direct-refused (1): ${refused() - n1} deposits after the restore, expected exactly one`)
          if (!(await storedRefusal())) violations.push('direct-refused (1): the second refusal was not stored')
          // (2) the process dies after the refusal was stored (the seed draws the steps in between)
          for (let j = r.int(3); j > 0; j--) await step()
          const n2 = refused()
          const d2 = med.direct.length
          kill('after the refusal of direct delivery was stored')
          med.faults.refuseDirect = false
          await afterKill()
          if ((await carriageOf(A))[aId] !== 'direct-refused') violations.push(`direct-refused (2): restored ${String((await carriageOf(A))[aId])}`)
          const before = new Set(Object.keys((await observe()).outbox))
          await send(A, aId)
          for (let j = 0; j < 3; j++) await step()
          const st = await observe()
          // the document sent after the restore
          const last = Object.entries(st.outbox).find(([d, o]) => !before.has(d) && o.recipient.contactId === aId)?.[1].history.at(-1)
          if (refused() !== n2 || med.direct.length !== d2) violations.push(`direct-refused (2): deposited after the restore (${refused() - n2} refused, ${med.direct.length - d2} relayed)`)
          else if (last?.status !== 'awaiting-transport') violations.push(`direct-refused (2): the new document is ${String(last?.status)}`)
          else hit(c)
          continue
        }
        case 'direct/mediator-unreachable': {
          // the switch first (a refusal of the routed form), then the mediator goes away for the
          // handshakes and sockets in mode direct
          armed.add('deposit/routed-refused')
          await send(A, aId)
          for (let j = 0; j < 3; j++) await step()
          armed.delete('deposit/routed-refused')
          if ((await carriageOf(A))[aId] !== 'direct') violations.push(`direct: carriage ${String((await carriageOf(A))[aId])} after the refusal`)
          // fresh tokens for both identities first (a renewal while the mediator answers)
          vc.advance(601_000)
          await send(A, aId)
          for (let j = 0; j < 3; j++) await step()
          // then the mediator refuses handshakes and sockets for five minutes (inside the tokens'
          // lifetime): the identities wait in the backoff, they do not authenticate per tick
          med.faults.authDown = true
          med.faults.refuseSockets = true
          netOfA.drop()
          await settle()
          const r0 = netOfA.requests()
          const s0 = med.counts.socketsRefused
          for (let j = 0; j < 60; j++) {
            if (j % 12 === 0) await send(A, aId)
            vc.advance(5000)
            await settle()
          }
          const made = netOfA.requests() - r0
          const sockets = med.counts.socketsRefused - s0
          med.faults.authDown = false
          med.faults.refuseSockets = false
          // no handshake (the tokens stand); sockets of A's and B's identities within the backoff
          if (made > 0 || sockets > 3 * 25) violations.push(`direct: ${made} requests of A, ${sockets} sockets in 5 min`)
          else hit(c, ` ${made} requests, ${sockets} sockets`)
          for (let j = 0; j < 10; j++) await step()
          await quiet72()
          continue
        }
        case 'displayed/bundle-arrives': {
          // one scan: A shows, a scanner scans; its bundle reaches A's card instance, A confirms, the
          // scanner is mutual and A's documents to it are carried by the instance the card became
          const S = await scanner()
          const { card } = await aShows()
          await scansA(S.h, card)
          const id = await newContact()
          if (!id) continue
          if (await mutualOver(S.h, id)) hit(c)
          await send(A, id)
          continue
        }
        case 'displayed/foreign-frame': {
          // a stranger writes to the card's connection DID: dropped before the holder, acknowledged,
          // logged with its sender shortened
          const { conn } = await aShows()
          await step()
          const X = await deriveWireIdentities(new Uint8Array(64).fill(111), med.did, new Uint8Array(32).fill(112))
          const f = await carriedFrame(X.conn, conn, FOREIGN_RKID, vc.now())
          const before = contacts(A).length
          const text = med.deliver(conn, f.bytes)
          await step()
          const logged = diagA.list().some((e) => e.code === 'carrier-card-frame-refused' && (e.detail ?? '').includes(shortDid(X.conn.did)))
          if ((await med.ackedBy(conn)).includes(await sha256hex(text)) && contacts(A).length === before && logged) hit(c)
          else violations.push(`displayed/foreign-frame: acked/contact/logged wrong (${logged})`)
          continue
        }
        case 'instances/overlapping-builds': {
          // every card build waits for its release (the builds of relationships run on): build 1 in
          // this generation, build 2 in the next; build 1 ends first, a tick plans again
          const gates: (() => void)[] = []
          const create = MediatorCarrierAdapter.create.bind(MediatorCarrierAdapter)
          const spy = vi.spyOn(MediatorCarrierAdapter, 'create').mockImplementation(async (...a: Parameters<typeof MediatorCarrierAdapter.create>) => {
            // a card's instance restores nothing (four arguments); a relationship's passes its ack state
            if (a.length === 4) await new Promise<void>((r) => gates.push(r))
            return create(...a)
          })
          let builds = 0
          let open = -1
          let conn = ''
          try {
            conn = (await aShows()).conn
            for (let j = 0; j < 400 && gates.length < 1; j++) await turn()
            A.deactivate?.()
            if (med.openSockets(conn) !== 0) violations.push(`${c}: ${med.openSockets(conn)} sockets after the first generation`)
            A.activate?.(ah)
            for (let j = 0; j < 400 && gates.length < 2; j++) await turn()
            gates[0]?.()
            for (let j = 0; j < 100; j++) await turn()
            // the carrier's tick plans again while build 2 is still held
            vc.advance(CARRIER_TICK_MS)
            for (let j = 0; j < 100; j++) await turn()
            builds = gates.length
            for (const g of gates) g()
          } finally {
            spy.mockRestore()
            for (const g of gates) g()
          }
          await settle()
          await step()
          open = med.openSockets(conn)
          await shutdown()
          const after = med.openSockets(conn)
          await reopen(false)
          if (builds === 2 && open === 1 && after === 0) hit(c)
          else violations.push(`${c}: ${builds} builds, ${open} sockets of the card, ${after} after the end of the opening`)
          continue
        }
        case 'displayed/record-during-collection': {
          // a frame sealed to the card is with A's holder (the card instance's collection held open)
          // when the optical record of a scanner's sent card arrives: the instance binds at once
          const S = await scanner()
          const { card, conn } = await aShows()
          const rkid = (card as unknown as { keyAgreement: string }).keyAgreement
          let release: () => void = () => undefined
          mlib.holdReceive = { rkid, until: new Promise<void>((r) => (release = r)), entered: false }
          const X = await deriveWireIdentities(new Uint8Array(64).fill(113), med.did, new Uint8Array(32).fill(114))
          const f = await carriedFrame(X.conn, conn, rkid, vc.now())
          med.deliver(conn, f.bytes)
          for (let j = 0; j < 400 && !mlib.holdReceive.entered; j++) await turn()
          S.online(false)
          await scansA(S.h, card)
          const qr = await S.h.current()!.sentCard(contacts(S.h)[0]?.id ?? '')
          if (!qr || !mlib.holdReceive.entered) throw Error(`${c}: no sent card, or the receive was never held`)
          const cap = await A.current()!.intent('confirmCard', '', `capture-${++k}`, { card: decodeCardLink(qr), role: 'sent' }).done
          if (!cap.ok) throw Error(`${c}: capture ${JSON.stringify(cap)}`)
          for (let j = 0; j < 20; j++) await turn()
          const id = contacts(A).find((x) => !knownAtA.has(x.id))?.id ?? ''
          // bound while the collection still runs: the relationship is carried by the card's instance
          const during = (await carriageOf(A))[id]
          mlib.holdReceive = null
          release()
          S.online(true)
          await step()
          if (id && during === 'routed') hit(c)
          else violations.push(`${c}: carriage ${String(during)} while the collection ran`)
          knownAtA = new Set(contacts(A).map((x) => x.id))
          if (id) await mutualOver(S.h, id)
          continue
        }
        case 'displayed/second-scan/same-collection':
        case 'displayed/second-scan/after-binding':
        case 'displayed/second-scan/after-optical': {
          // two scanners of one card: one contact at A, every frame leaves the mediator; the way the
          // second bundle is refused is forced
          const first = await scanner()
          const second = await scanner()
          const before = new Set(contacts(A).map((x) => x.id))
          const { card, conn } = await aShows()
          const d0 = diagA.list().length
          if (c === 'displayed/second-scan/same-collection') {
            // both bundles in one collection: the first binds, the carrier drops the second
            holdCard = { frames: [] }
            await scansA(first.h, card)
            await scansA(second.h, card)
            // the bundles are on their way (the scanners' deposits, the mediator's routing): their work,
            // not device time; a step would let the scanners deposit again (more frames than bundles)
            await settle()
            const held = holdCard.frames.splice(0)
            holdCard = null
            await Promise.all(held.map((f) => f()))
            await step()
            const dropped = diagA.list().slice(d0).some((e) => e.code === 'carrier-card-frame-refused' && (e.detail ?? '').startsWith('not the counterpart'))
            if (held.length !== 2 || !dropped) violations.push(`${c}: ${held.length} frames held, dropped by the carrier ${dropped}`)
          } else if (c === 'displayed/second-scan/after-binding') {
            await scansA(first.h, card)
            await newContact()
            await scansA(second.h, card)
            for (let j = 0; j < 2; j++) await step()
            if (!diagA.list().slice(d0).some((e) => e.code === 'wire-frame-refused')) violations.push(`${c}: the wire refused nothing`)
          } else {
            // the first scanner is offline: A takes its sent card optically, the record binds the
            // instance; the second scanner's bundle meets the bound wire; the first one's comes later
            first.online(false)
            await scansA(first.h, card)
            const qr = await first.h.current()!.sentCard(contacts(first.h)[0]?.id ?? '')
            if (!qr) throw Error(`${c}: no sent card`)
            const cap = await A.current()!.intent('confirmCard', '', `capture-${++k}`, { card: decodeCardLink(qr), role: 'sent' }).done
            if (!cap.ok) throw Error(`${c}: capture ${JSON.stringify(cap)}`)
            await step()
            await scansA(second.h, card)
            for (let j = 0; j < 2; j++) await step()
            first.online(true)
            for (let j = 0; j < 3; j++) await step()
            if (!diagA.list().slice(d0).some((e) => e.code === 'wire-frame-refused')) violations.push(`${c}: the wire refused nothing`)
          }
          const made = contacts(A).filter((x) => !before.has(x.id))
          // every frame at the card's connection DID left the mediator (acknowledged)
          const open = await med.unacked(conn)
          if (made.length === 1 && open === 0) hit(c)
          else violations.push(`${c}: ${made.length} contacts, ${open} frames not acknowledged`)
          for (const x of made) await aConfirms(x.id)
          await step()
          continue
        }
        case 'displayed/expired': {
          // the instance listens while the holder resolves the challenge open, past CHALLENGE_MAX_AGE,
          // and closes when it resolves unknown (RLTP-VTI-1250, 1270)
          const { card, conn } = await aShows()
          await step()
          const issuedAt = Date.parse((card as unknown as { challenge: { issuedAt: string } }).challenge.issuedAt)
          vc.advance(issuedAt + CHALLENGE_MAX_AGE + 60_000 - vc.now())
          await settle()
          const open = med.openSockets(conn)
          vc.advance(challengeEnd({ issuedAt }) - vc.now())
          await settle()
          await step()
          // the displayed card leaves the app-db at its challenge's end (TRANSPORT.md "Delivery hints")
          const challenge = (card as unknown as { challenge: { value: string } }).challenge.value
          const kept = challenge in ((await appA.get<Record<string, unknown>>('kv', KV.displayed)) ?? {})
          if (open === 1 && med.openSockets(conn) === 0 && !kept) hit(c)
          else violations.push(`displayed/expired: sockets ${open} past the age bound, ${med.openSockets(conn)} after the end, displayed entry kept ${kept}`)
          continue
        }
        case 'displayed/late-bundle': {
          // the scanner was offline at the scan; its bundle comes past CHALLENGE_MAX_AGE, inside the
          // skew tolerance: the holder still resolves the challenge open, the instance takes it
          const S = await scanner()
          const { card } = await aShows()
          S.online(false)
          await scansA(S.h, card)
          const issuedAt = Date.parse((card as unknown as { challenge: { issuedAt: string } }).challenge.issuedAt)
          vc.advance(issuedAt + CHALLENGE_MAX_AGE + 60_000 - vc.now())
          await settle()
          S.online(true)
          const id = await newContact()
          if (!id) continue
          if (await mutualOver(S.h, id)) hit(c)
          continue
        }
        case 'displayed/queue': {
          const S1 = await scanner()
          const S2 = await scanner()
          const known = new Set(contacts(A).map((x) => x.id))
          const one = await aShows()
          const two = await aShows()
          const displayed = (await appA.get<Record<string, { nonce: string }>>('kv', KV.displayed)) ?? {}
          const n1 = displayed[one.card.challenge.value]?.nonce
          const n2 = displayed[two.card.challenge.value]?.nonce
          const open = () => (A.current()?.models()?.decisions ?? []).flatMap((d) => (d.kind === 'encounter-confirm' ? [d] : []))
          // arrival differs from the order the cards were shown: the later card is scanned first, so
          // the queue's order (arrival, `openedAt`) is told apart from the cards' order (review 468 #3)
          await scansA(S2.h, two.card)
          for (let j = 0; j < 6 && open().length < 1; j++) await step()
          await scansA(S1.h, one.card)
          for (let j = 0; j < 6 && open().length < 2; j++) await step()
          knownAtA = new Set(contacts(A).map((x) => x.id))
          const entries = () =>
            open().flatMap((d) => (d.answers ? [{ id: d.id, contactId: d.contactId, name: null, openedAt: d.openedAt, validUntil: d.answers.validUntil }] : []))
          const q0 = incomingQueue(entries(), vc.now(), [])
          const cards0 = q0.map((e) => open().find((d) => d.id === e.id)?.answers?.card)
          if (q0.length !== 2 || cards0[0] !== n2 || cards0[1] !== n1 || contacts(A).filter((x) => !known.has(x.id)).length !== 2) {
            violations.push(`${c}: queue ${q0.length}, cards ${cards0.map(String).join(',')} (want ${String(n2)},${String(n1)})`)
            continue
          }
          const [first, second] = q0 as [(typeof q0)[number], (typeof q0)[number]]
          // the process dies right after the holder committed the counter-step, before the intent's done
          killNow = kill
          mlib.afterCounter = () => {
            mlib.afterCounter = null
            kill('between the confirmation and its save')
          }
          await A.current()!
            .intent('counterVerify', `c:${first.contactId}`, `counter-q-${first.contactId}`, { contactId: first.contactId })
            .done.catch(() => undefined)
          if (!killed) {
            violations.push(`${c}: the counter-step never committed`)
            continue
          }
          await afterKill()
          // steps until the recovery completed the first and S2 is mutual (bounded), never a fixed count
          const recovered = () => !open().some((d) => d.id === first.id) && contacts(S2.h)[0]?.verification === 'mutual'
          for (let j = 0; j < 6 && !recovered(); j++) await step()
          const q1 = incomingQueue(entries(), vc.now(), [])
          const stillSecond = open().find((d) => d.id === second.id)
          const s2 = contacts(S2.h)[0]?.verification
          if (q1.length !== 1 || q1[0]?.id !== second.id || stillSecond?.answers?.card !== n1 || open().some((d) => d.id === first.id) || s2 !== 'mutual') {
            violations.push(`${c}: after the restart queue ${q1.map((e) => e.id).join(',')}, second names ${String(stillSecond?.answers?.card)}, first open ${open().some((d) => d.id === first.id)}, S2 ${String(s2)}`)
            continue
          }
          await aConfirms(second.contactId ?? '')
          for (let j = 0; j < 4 && contacts(S1.h)[0]?.verification !== 'mutual'; j++) await step()
          if (contacts(S1.h)[0]?.verification === 'mutual' && open().length === 0) hit(c)
          else violations.push(`${c}: S1 ${String(contacts(S1.h)[0]?.verification)}, ${open().length} open`)
          continue
        }
        case 'kill/displayed-pending': {
          // the process dies with the card on display; the bundle waits at the mediator; the next
          // process opens the card's instance again from the displayed cards and takes it
          const S = await scanner()
          const { card } = await aShows()
          await step()
          kill('with a card on display')
          await scansA(S.h, card)
          await step()
          await afterKill()
          const id = await newContact()
          if (!id) continue
          if (await mutualOver(S.h, id)) hit(c)
          continue
        }
        case 'kill/between-commit-and-bind': {
          // A's holder commits the bundle; the process dies before the binding and the conclusion: the
          // next process carries the relationship from its hint, the mediator offers the frame again,
          // the holder absorbs it (only the diagnosis of the frame's sender is lost)
          const S = await scanner()
          const { card, conn } = await aShows()
          await step()
          killNow = kill
          mlib.afterReceive = (r) => {
            if (killed || r.disposition !== 'unique' || !r.events?.some((e) => e.type === 'encounter.recorded')) return
            mlib.afterReceive = null
            kill('between the commit of the bundle and the binding')
          }
          await scansA(S.h, card)
          for (let j = 0; j < 4 && !killed; j++) await step()
          if (!killed) {
            violations.push(`${c}: the bundle never reached A`)
            continue
          }
          await afterKill()
          const id = await newContact()
          if (!id) continue
          // the frame, never concluded, came again and was absorbed: nothing at the card stays
          const open = await med.unacked(conn)
          if (open !== 0) violations.push(`${c}: ${open} frames at the card not acknowledged after the restart`)
          else if (await mutualOver(S.h, id)) hit(c)
          continue
        }
        case 'answer/refused-across-openings':
        case 'answer/held-across-openings': {
          // the document is accepted, the opening ends, then the counterpart answers: the next process
          // binds the answer to the accepted document the holder offers (RLTP-VTI-5065)
          const refusal = c === 'answer/refused-across-openings'
          const d = await sendLost()
          const n = sent
          if ((await statusAt(d))?.status !== 'accepted') violations.push(`${c}: the document is ${String((await statusAt(d))?.status)} before the answer`)
          await shutdown()
          const f = await answerFrame(d, refusal ? 'unsupportedType' : 'next-step')
          const text = med.deliver(f.to, f.bytes)
          await reopen(true)
          for (let j = 0; j < 3; j++) await step()
          const st = await statusAt(d)
          const line = lineOf(n)?.delivery
          const want = refusal ? { phase: 'failed', reason: 'rejected', code: 'unsupportedType', retry: { ok: false, reason: 'not-supported' } } : { phase: 'accepted', held: true }
          const ok = refusal ? st?.status === 'failed' && st.reason === 'rejected-by-receiver' && st.code === 'unsupportedType' : st?.status === 'accepted' && st.held === true
          const acked = (await med.ackedBy(f.to)).includes(await sha256hex(text))
          if (ok && canon(line) === canon(want) && acked) hit(c)
          else violations.push(`${c}: holder ${JSON.stringify(st)}, line ${JSON.stringify(line)}, acknowledged ${acked}`)
          continue
        }
        case 'answer/held-then-acknowledged': {
          // B is offline: A's document waits at the mediator; the counterpart answers with a next step
          // (held); B comes back, its holder acknowledges the document: delivered
          netOfB.setOnline(false)
          const known = new Set(Object.keys((await observe()).outbox))
          await send(A, aId)
          const n = sent
          await step()
          const d = Object.keys((await observe()).outbox).find((x) => !known.has(x)) ?? ''
          const f = await answerFrame(d, 'next-step')
          med.deliver(f.to, f.bytes)
          for (let j = 0; j < 2; j++) await step()
          const st1 = await statusAt(d)
          const line1 = lineOf(n)?.delivery
          netOfB.setOnline(true)
          for (let j = 0; j < 8 && (await statusAt(d))?.status !== 'delivered'; j++) await step()
          const st2 = await statusAt(d)
          const line2 = lineOf(n)?.delivery
          if (st1?.status === 'accepted' && st1.held === true && canon(line1) === canon({ phase: 'accepted', held: true }) && st2?.status === 'delivered' && canon(line2) === canon({ phase: 'delivered', late: false })) hit(c)
          else violations.push(`${c}: ${JSON.stringify(st1)} / ${JSON.stringify(line1)} then ${JSON.stringify(st2)} / ${JSON.stringify(line2)}`)
          continue
        }
        case 'answer/indeterminate-retryable':
        case 'answer/indeterminate-final': {
          // the counterpart cannot decide (trust-task-error/0.6 indeterminate, retryable or not): never a
          // refusal; the document stays accepted (not held), the line says sent, the answer is
          // acknowledged at the conclusion and its diagnosis noted once (RLTP-VTI-5020, lib 0.10.1)
          const retryable = c === 'answer/indeterminate-retryable'
          const d = await sendLost()
          const n = sent
          const d0 = diagA.list().length
          const f = await answerFrame(d, retryable ? 'indeterminate' : 'indeterminate-final')
          const text = med.deliver(f.to, f.bytes)
          for (let j = 0; j < 3; j++) await step()
          const st = await statusAt(d)
          const line = lineOf(n)?.delivery
          const acked = (await med.ackedBy(f.to)).includes(await sha256hex(text))
          const noted = diagA.list().slice(d0).filter((e) => e.code === 'carrier-answer-indeterminate').map((e) => e.detail)
          if (st?.status === 'accepted' && st.held !== true && canon(line) === canon({ phase: 'accepted' }) && acked && canon(noted) === canon([`retryable ${retryable}`])) hit(c)
          else violations.push(`${c}: holder ${JSON.stringify(st)}, line ${JSON.stringify(line)}, acknowledged ${acked}, noted ${JSON.stringify(noted)}`)
          continue
        }
        case 'answer/report-throws': {
          // the holder cannot record the answer's report: the answer stays unacknowledged; once it can,
          // a later collection records it and concludes
          const d = await sendLost()
          const f = await answerFrame(d, 'unsupportedType')
          mlib.failAnswerReports = true
          const text = med.deliver(f.to, f.bytes)
          await step()
          const qid = await sha256hex(text)
          const ackedWhileFailing = (await med.ackedBy(f.to)).includes(qid)
          const st1 = await statusAt(d)
          mlib.failAnswerReports = false
          for (let j = 0; j < 3; j++) await step()
          const st2 = await statusAt(d)
          const acked = (await med.ackedBy(f.to)).includes(qid)
          if (!ackedWhileFailing && st1?.status === 'accepted' && st2?.status === 'failed' && st2.code === 'unsupportedType' && acked) hit(c)
          else violations.push(`${c}: acknowledged while failing ${ackedWhileFailing}, ${JSON.stringify(st1)} then ${JSON.stringify(st2)}, acknowledged ${acked}`)
          continue
        }
        case 'kill/between-record-and-conclude': {
          // the holder recorded the answer's report; the process dies before the conclusion
          const d = await sendLost()
          const f = await answerFrame(d, 'unsupportedType')
          mlib.afterAnswerReport = () => {
            mlib.afterAnswerReport = null
            kill('between the record of an answer and its conclusion')
          }
          const text = med.deliver(f.to, f.bytes)
          for (let j = 0; j < 4 && !killed; j++) await step()
          if (!killed) {
            violations.push(`${c}: the answer was never recorded`)
            continue
          }
          const qid = await sha256hex(text)
          const ackedBeforeRestart = (await med.ackedBy(f.to)).includes(qid)
          const history1 = canon((await observe()).outbox[d]?.history ?? null)
          await afterKill()
          for (let j = 0; j < 3; j++) await step()
          const st = await statusAt(d)
          const history2 = canon((await observe()).outbox[d]?.history ?? null)
          const acked = (await med.ackedBy(f.to)).includes(qid)
          // nothing more comes after the conclusion: the queue is empty, the history unchanged
          for (let j = 0; j < 3; j++) await step()
          const history3 = canon((await observe()).outbox[d]?.history ?? null)
          const open = await med.unacked(f.to)
          if (!ackedBeforeRestart && st?.status === 'failed' && st.code === 'unsupportedType' && history1 === history2 && history2 === history3 && acked && open === 0) hit(c)
          else violations.push(`${c}: acknowledged before the restart ${ackedBeforeRestart}, ${JSON.stringify(st)}, history ${history1 === history2 ? 'kept' : `${history1} -> ${history2}`}${history2 === history3 ? '' : ` -> ${history3}`}, acknowledged ${acked}, ${open} open`)
          continue
        }
        case 'kill/between-conclude-and-persist': {
          // the counterpart holds A's routed deposit open (a next step); A records it and concludes, the
          // answer is acknowledged at the mediator, and the process dies before the ack state write that
          // answers the open deposit lands
          const d = await sendLost()
          const key = [...(await appA.readAll()).kv.entries()].find(([k, v]) => k.startsWith(KV.acks) && namesOpen(v, d))?.[0]
          if (!key) {
            violations.push(`${c}: the routed deposit is not open in the stored send state`)
            continue
          }
          dropOpen = { digest: d, recorded: false, held: 0 }
          const g = dropOpen
          mlib.afterAnswerReport = (r) => {
            if (r.digest === d && r.status === 'accepted') g.recorded = true
          }
          const f = await answerFrame(d, 'next-step')
          const text = med.deliver(f.to, f.bytes)
          const qid = await sha256hex(text)
          for (let j = 0; j < 6 && !(g.held > 0 && (await med.ackedBy(f.to)).includes(qid)); j++) await step()
          const acked = (await med.ackedBy(f.to)).includes(qid)
          const st1 = await statusAt(d)
          if (!(g.recorded && g.held > 0 && acked && st1?.status === 'accepted' && st1.held === true)) {
            violations.push(`${c}: recorded ${g.recorded}, write held ${g.held}, acknowledged ${acked}, ${JSON.stringify(st1)}`)
            dropOpen = null
            mlib.afterAnswerReport = null
            continue
          }
          kill('after the conclusion of a next step, before the ack state write')
          dropOpen = null
          mlib.afterAnswerReport = null
          const stillOpen = namesOpen(await appA.get('kv', key), d)
          await afterKill()
          await quiet72()
          const mode = (await carriageOf(A))[aId]
          const st2 = await statusAt(d)
          if (stillOpen && mode === 'routed' && st2?.status === 'accepted' && st2.held === true) hit(c)
          else violations.push(`${c}: stored open ${stillOpen}, carriage ${String(mode)}, ${JSON.stringify(st2)}`)
          continue
        }
        case 'routed/deadline-switch': {
          med.faults.dropRouted = true
          await send(A, aId)
          await step()
          // 72 h of quiet in four jumps: the instance concludes empty collections, its queue is empty
          for (let j = 0; j < 4; j++) {
            vc.advance(19 * HOUR)
            for (const cb of life) cb('active')
            await settle()
            await step()
          }
          med.faults.dropRouted = false
          const mode = (await carriageOf(A))[aId]
          if (mode === 'direct') {
            hit(c)
          } else violations.push(`deadline: carriage ${String(mode)} after 76 h`)
          await send(A, aId)
          await step()
          continue
        }
        default:
          break
      }
      switch (op) {
        case 'aSend':
          await send(A, aId)
          break
        case 'bSend':
          await send(B, bId)
          break
        case 'lock':
          await shutdown()
          await reopen(false)
          break
        case 'end':
          await shutdown()
          log.push('  (process end)')
          await reopen(true)
          break
        case 'offline':
          netA.set('offline')
          break
        case 'online':
          netA.set('online')
          break
        case 'jump':
          vc.advance((1 + r.int(30)) * 60_000)
          for (const cb of life) cb('active')
          break
        case 'tick':
          break
      }
      await step()
      // a late answer comes after the next step (rule 3: it belongs to the generation it began in)
      for (const h of holds.splice(0)) h.release()
      await step()
      await observe()
      if (violations.length) break
    }
    log.push('end')
    standing.step = 'the end (no faults, online)'
    armed.clear()
    mlib.reset()
    netA.set('online')
    for (const h of holds.splice(0)) h.release()
    if (!violations.length) {
      for (let i = 0; i < 6; i++) await step()
      const st = await observe()
      for (const [d, o] of Object.entries(st.outbox)) {
        const last = o.history.at(-1)?.status
        const text = textOf(d, o)
        if (uncarried.has(o.recipient.contactId)) {
          if (last !== 'submitted' && last !== 'awaiting-transport') violations.push(`${d.slice(0, 10)} to a relationship not carried is ${last}`)
        } else if (refusedDirect.has(o.recipient.contactId)) {
          // by phase: before the refusal delivered; the refused deposits accepted (the mediator dropped
          // them); after them in custody
          const want = beforeRefusal.has(d) ? ['delivered'] : refusedDeposits.has(d) ? ['accepted'] : ['submitted', 'awaiting-transport']
          if (!want.includes(String(last))) violations.push(`${d.slice(0, 10)} to a relationship refused direct delivery (${beforeRefusal.has(d) ? 'before the refusal' : refusedDeposits.has(d) ? 'a refused deposit' : 'after the refusal'}) is ${last}`)
        } else if (folded.has(o.recipient.contactId)) {
          if (last !== 'submitted' && last !== 'awaiting-transport' && last !== 'accepted' && last !== 'delivered') violations.push(`${d.slice(0, 10)} to a folded relationship is ${last}`)
        } else if (last !== 'delivered' && !(last === 'failed' && lost.has(text)) && !(lost.has(text) && last === 'accepted')) violations.push(`${d.slice(0, 10)} still ${last} at the end`)
      }
      if (holds.length) violations.push('a held answer is still pending')
    }
  } finally {
    armed.clear()
    mlib.reset()
    mlib.chain = null
    ctx.inUse = false
    for (const h of holds.splice(0)) h.release()
    await shutdown().catch(() => undefined)
    for (const [h, x] of [[B, bh] as [typeof A, HolderHandle], ...others]) {
      await h.quiesce(x).catch(() => undefined)
      await h.seal(x).catch(() => undefined)
      await h.close(x).catch(() => undefined)
    }
    store.close()
    appA.close()
  }
  if (process.env.LOG) (await import('node:fs')).writeFileSync(process.env.LOG, log.join('\n'))
  expect(violations, `seed ${seed} (rerun: SEED=${seed})\n${log.join('\n')}`).toEqual([])
}

/** A's carriage per contact, as the port shows it */
async function carriageOf(h: { current(): { carriage: { get(): { contacts: Readonly<Record<string, string>> } } } | null }) {
  return h.current()?.carriage.get().contacts ?? {}
}

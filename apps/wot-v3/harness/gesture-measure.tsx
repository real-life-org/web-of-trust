// harness.html?measure=gestures (harness target only): how long the gestures a person feels take on the
// device it runs on, and where the time goes. Phone A meets `peers` people over the connection ceremony
// and the mediator double, writes `msgs` messages with each and gets as many back; the first `pending`
// people then go offline and A writes each of them 3 more, which stay undelivered. The stock of A is
// checked; then every phone closes, the contacts the gestures go to that are online are reopened and A is
// reopened cold twice (the second cold open measured), and the stock is checked again. Then A shows its code, gives trust and sends a message, five times
// each (as far as there are contacts). Per gesture: the time to its result, the longest block of the main
// thread meanwhile (the largest gap between two turns of a zero-delay ticker), and what the adapter of A
// did (perf.ts: counters and spans) until the result and until the phones came to rest; for the code also
// the time until the real QR component is on screen, for the message the time until it shows in A's real
// conversation screen, sent from its composer (send-visible.tsx). The loopback devices of the harness
// (harness/loopback.ts): the real adapter and the real library; A on the browser's IndexedDB (`idb=real`,
// in databases of its own under a prefix of the run, deleted after it; harness/measure-scope.ts) or the
// in-memory one (`idb=fake`), the others always in memory.
// A is the only owner of its databases in a run, so its holder store answers reads from memory
// (store-idb.ts, exclusive); `reads=row` measures the row check per read instead. `holder=rows` measures A on
// the library's rows over the IndexedDB record store (holder-rows.ts) instead of on the one value
// (`holder=one`): the stock is built, grown or restored on the one value, and once it stands A is opened on
// rows. On either holder A opens once not measured (on rows that opening copies the one value; on both it does
// a migration of the stored state), then measured.
// Copies the result as text. Parameters: `peers` (default 8), `msgs` (default 10), `pending` (default 0),
// `idb` (default real), `reads` (default memory; `row`), `holder` (default one; `rows`), `save=1` (hand the built stock to the driver as a
// snapshot before measuring), `stock=<name>` (measure on a snapshot the driver hands over, no build),
// `grow=<n>` (with `stock`: A meets more phones until it has n contacts, then as after a build),
// `build` and `lib` (the app commit and library version a snapshot's header names). Snapshots:
// harness/stock-snapshot.ts; the driver: scripts/measure-gestures.mjs.
import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import type { ContactId, ConversationKey } from '../src/port'
import { conversationScreen, frame } from './send-visible'
import { virtualClock, type FakeDevice, type VirtualClock } from '../src/platform/fake'
import { IDBFactory as FakeIDBFactory, IDBKeyRange as FakeIDBKeyRange } from 'fake-indexeddb'
import { webClipboard, webClock } from '../src/platform/web'
import { QrCode } from '../src/ui/components'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type EntropyUsed, type LoopbackDevice } from './loopback'
import { DOUBLE_DID, mediatorDouble, phoneNet, type MediatorDouble } from './mediator-double'
import { appDbName, CARRIER_TICK_MS, createPerfProbe, HOLDER_CODEC, holderDbName, type MemoryPerfProbe, type PerfSnapshot } from '../src/adapters/rltp'
import { countsText, keptIndices, PENDING_MSGS, peerSeed, RUNS, SEED_A, sealedStateBytes, snapshotLines, snapshotReader, targetsOf, type Restored, type StockCounts, type StockMeta, type StockSession } from './stock-snapshot'
import { measureScope } from './measure-scope'
import { holderMigrated, holderOnRows, type RowsConversion } from './holder-rows'
import type { HolderOpener } from '../src/adapters/rltp/session'
import { MAX_PEERS, measureCounts, measureHolder, breakdownText, phaseTally, commitRows, commitTableText, conversationStock, spreadText, stockProblems, succeeded, timed, timelineText, untilCalm, watchVisibility, type ConversationStock } from './gesture-timing'

/** the rounds the phones get to come to rest: a gesture, or one meeting of the build (a meeting of a large
 *  stock takes more rounds than a gesture; a run that never rests still ends, after this many) */
const REST_ROUNDS = 20_000

interface Run {
  readonly label: string
  /** the contact the gesture went to was online or offline; null for a gesture without one */
  readonly where: 'online' | 'offline' | null
  readonly ms: number
  readonly block: number
  /** the code only: until the QR component is on screen (two animation frames after it rendered; its
   *  removal afterwards not included) */
  readonly visible?: number
  /** the message only: the delivery phase the conversation showed for it when it first appeared */
  readonly visiblePhase?: string
  readonly atDone: PerfSnapshot
  readonly atRest: PerfSnapshot
}

interface Gesture {
  readonly name: string
  readonly note: string
  readonly runs: readonly Run[]
}

export interface Options {
  readonly peers: number
  readonly msgs: number
  readonly pending: number
  /** A on the browser's IndexedDB; the in-memory one otherwise */
  readonly realIdb: boolean
  /** A's holder store answers reads from memory (exclusive); a row check per read otherwise */
  readonly memoryReads: boolean
  /** the holder the measured A opens on: the one value (default) or rows (holder-rows.ts) */
  readonly holder?: 'one' | 'rows'
  /** after the build (or the growth), hand the stock to the driver as a snapshot (stock-snapshot.ts) */
  readonly save?: boolean
  /** measure on the stock of a snapshot the driver hands over, named so; no build */
  readonly stock?: string | null
  /** with `stock`: A first meets more phones until it has this many contacts (a stock built in several
   *  sessions: each saved, the next grown from it) */
  readonly grow?: number
  /** the stock only: built, grown or restored, saved when asked, checked and A opened cold; no gestures */
  readonly only?: boolean
  /** the app commit and the library version of the served harness build (harness-build.json), for a
   *  snapshot's header */
  readonly build?: string
  readonly lib?: string
}

/** The hand-over of a snapshot to and from the page's driver. The page's own goes through `window`
 *  (`pageStockIo`); tests hand lines over directly. `take` feeds the reader every line and returns what
 *  it restored; `give` hands out the lines of a snapshot. */
export interface StockIo {
  take(reader: ReturnType<typeof snapshotReader>): Promise<Restored>
  give(lines: AsyncGenerator<string>): Promise<void>
}

/** A's cold open: from reopening it on its databases to the first published models */
interface ColdOpen {
  readonly ms: number
  readonly block: number
  /** until the phones came to rest after it */
  readonly restMs: number
  readonly atDone: PerfSnapshot
  readonly atRest: PerfSnapshot
}

export interface Outcome {
  /** the counts of the stock measured on, as the stock check found them on A */
  readonly counts: { readonly peers: number; readonly msgs: number; readonly pending: number }
  /** the holder A was measured on */
  readonly holder: 'one' | 'rows'
  /** how the stock came to be: built in this run, or restored from a snapshot */
  readonly source: string[]
  readonly setupMs: number
  readonly stock: string[]
  readonly open: ColdOpen
  readonly gestures: readonly Gesture[]
}

/** The hand-over of a snapshot between the page and its driver (scripts/measure-gestures.mjs), through
 *  `window`. Out: the driver reads the lines with `next()` until it answers null, then calls `done()`.
 *  In: the driver pushes each line with `push()` and then calls `end()`; `fail()` when it cannot go on. */
export interface StockOut {
  next(): Promise<string | null>
  done(): void
}
export interface StockIn {
  push(line: string): Promise<void>
  end(): void
  fail(reason: string): void
}
declare global {
  interface Window {
    __wotStockOut?: StockOut
    __wotStockIn?: StockIn
  }
}

/** The phones of a run on one mediator double and one virtual clock, and their rest. */
function world(med: MediatorDouble, clock: VirtualClock, probe: MemoryPerfProbe) {
  const phones: LoopbackDevice[] = []
  const nets = new Map<LoopbackDevice, ReturnType<typeof phoneNet>>()
  /** `measured`: the phone the probe watches; `idb`: its databases (a fresh in-memory IndexedDB when
   *  absent); `existing`: reopened on them, not set up */
  const make = async (id: string, words: string, seed: number, o: { measured?: { exclusive: boolean; holderOpener?: HolderOpener }; idb?: IDBFactory; existing?: { device: FakeDevice; entropyUsed: EntropyUsed } } = {}) => {
    const net = phoneNet(med.net)
    const d = await loopbackDevice({
      carrier: { mediator: { did: med.did, net: net.net } },
      id,
      name: id,
      words,
      clock,
      seed,
      ceremony: 'shared-connect',
      ...(o.measured ? { perf: probe, ...o.measured } : {}),
      ...(o.idb ? { idb: o.idb } : {}),
      ...(o.existing ? { existing: o.existing } : {}),
    })
    phones.push(d)
    nets.set(d, net)
    return d
  }
  /** a phone leaves the run (its session locked before): no longer waited for */
  const retire = (d: LoopbackDevice) => {
    const i = phones.indexOf(d)
    if (i >= 0) phones.splice(i, 1)
    nets.delete(d)
  }
  const busy = (d: LoopbackDevice) => {
    const s = d.port.session() as { transportBusy(): number; timerBusy(): number; holderBusy?: () => number } | null
    return (s?.transportBusy() ?? 0) + (s?.timerBusy() ?? 0) + (s?.holderBusy?.() ?? 0)
  }
  const settle = async () => {
    let last = ''
    await untilCalm(
      async () => {
        await med.settled()
        for (const p of phones) await p.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      },
      () => {
        const now = JSON.stringify(phones.map((p) => p.port.session()?.models()?.revision))
        const calm = phones.every((p) => busy(p) === 0) && now === last
        last = now
        return calm
      },
      REST_ROUNDS,
      'the phones',
    )
  }
  return { med, clock, probe, phones, nets, make, retire, settle }
}
type World = ReturnType<typeof world>

/** what the stock check found on A */
export interface Checked {
  readonly counts: StockCounts
  /** the counts of the stock as found: contacts, messages each way per conversation, contacts offline */
  readonly found: { readonly peers: number; readonly msgs: number; readonly pending: number }
  readonly lines: string[]
}

/** The stock of A against what the run built: the contact count; per conversation the messages received and
 *  sent; the offline contacts exactly `pending`, the first ones; the undelivered messages exactly the open
 *  ones; the sync's count of open messages (`pendingOut` of its last attempt, read from the probe). Throws
 *  with what differs. */
export function checkStock(A: LoopbackDevice, o: Pick<Options, 'peers' | 'msgs' | 'pending'>, meta: StockMeta, probe: MemoryPerfProbe): Checked {
  const offline = new Set(meta.peers.filter((p) => p.offline).map((p) => p.id))
  const problems: string[] = []
  if (offline.size !== o.pending || meta.peers.some((p) => p.offline !== p.index < o.pending)) problems.push(`${offline.size} contacts offline, expected the first ${o.pending}`)
  if (meta.open.length !== o.pending * PENDING_MSGS) problems.push(`${meta.open.length} messages written while offline, expected ${o.pending * PENDING_MSGS}`)
  const contacts = A.port.stores.contacts.get()
  const conversations: ConversationStock[] = meta.peers.map(({ id }) => {
    const c = A.port.stores.conversation(`c:${id as ContactId}`).get()
    if (c.status !== 'ready') throw new Error(`stock: the conversation with ${id} is ${c.status}`)
    return conversationStock(id, c.value.items as Parameters<typeof conversationStock>[1])
  })
  // the open messages as the sync of A counts them (`pendingOut` of its last attempt): a digest, not delivered
  const pendingOut = probe.snapshot().last['sync.pendingOut']
  problems.push(
    ...stockProblems(
      // a message to an offline contact is taken by the mediator: `ok`, then `accepted`, never delivered
      { contacts: o.peers, received: o.msgs, sent: (id) => o.msgs + (offline.has(id) ? PENDING_MSGS : 0), accepted: (id) => (offline.has(id) ? PENDING_MSGS : 0), open: meta.open },
      { contacts: contacts.status === 'ready' ? contacts.value.length : -1, conversations, pendingOut },
    ),
  )
  if (problems.length > 0) throw new Error(`the stock of A is not what the run built: ${problems.join('; ')}`)
  const undelivered: Record<string, number> = {}
  for (const c of conversations) for (const [phase, n] of Object.entries(c.undelivered)) undelivered[phase] = (undelivered[phase] ?? 0) + n
  const openOut = Object.values(undelivered).reduce((a, b) => a + b, 0)
  const counts: StockCounts = { contacts: contacts.status === 'ready' ? contacts.value.length : -1, conversations: conversations.length, openOut, pendingOut: pendingOut ?? null }
  // what was found, each checked equal to what was expected above
  const found = { peers: counts.contacts, msgs: conversations[0]?.received ?? 0, pending: offline.size }
  const lines = [
    `stock of A checked: ${found.peers} contacts; each conversation ${found.msgs} received and ${found.msgs} sent, delivered` +
      (found.pending > 0 ? `; to each of the ${found.pending} offline ${PENDING_MSGS} more, accepted by the mediator, not delivered` : ''),
    `own messages of A not delivered before measuring: ${openOut}` + (openOut > 0 ? ` (${Object.entries(undelivered).map(([p, n]) => `${p} ${n}`).join(', ')}), exactly the ones written while offline` : ''),
    `open messages the sync of A reads a delivery status for (sync.pendingOut of its last attempt): ${pendingOut ?? 'none counted'}`,
  ]
  return { counts, found, lines }
}

/** the counts found on a reopened A are the ones `what` names; throws naming both */
function sameStock(found: StockCounts, expected: StockCounts, what: string): void {
  if (found.contacts !== expected.contacts || found.conversations !== expected.conversations || found.openOut !== expected.openOut || found.pendingOut !== expected.pendingOut)
    throw new Error(`the stock of A after reopening (${countsText(found)}) differs from ${what} (${countsText(expected)})`)
}

type Met = { index: number; id: ContactId; phone: LoopbackDevice | null; offline: boolean; seed: number }

/** A meets the `i`th phone over the ceremony, and messages go both ways, `o.msgs` each */
async function meet(w: World, A: LoopbackDevice, i: number, o: Options): Promise<Met & { phone: LoopbackDevice }> {
  const { clock, settle } = w
  const P = await w.make(`P${i}`, generateMnemonic(wordlist), peerSeed(i))
  const { bAtA, aAtB } = await meetOverCeremony(A, P, settle)
  // the relationship carries messages once each side's first document arrived over the carrier, on its ticks
  for (let t = 0; t < 3; t++) {
    clock.advance(CARRIER_TICK_MS)
    await settle()
  }
  for (let m = 0; m < o.msgs; m++) {
    succeeded(await A.port.trust.send(`c:${bAtA}`, `hello ${m} from A`, `d-${i}-${m}`).done, `A's message ${m} to P${i}`)
    succeeded(await P.port.trust.send(`c:${aAtB}`, `hello ${m} back`, `e-${i}-${m}`).done, `P${i}'s message ${m} to A`)
  }
  await settle()
  return { index: i, id: bAtA, phone: P, offline: false, seed: peerSeed(i) }
}

/** Builds the stock: A meets `peers` phones over the ceremony, messages go both ways, the first `pending`
 *  go offline and A writes to them. Returns A, the phones met (all still in the world) and what a snapshot
 *  keeps. */
async function build(w: World, o: Options, idb: IDBFactory | null, progress: (s: string) => void, track: (A: LoopbackDevice) => void) {
  // A is the measured phone: its probe, and with idb=real the run's scope of the browser's IndexedDB.
  // Its databases are its own (a fresh in-memory IndexedDB, or names under the run's prefix that no one
  // else opens), so it may answer reads from memory as the app does under the Web Lock
  const A = await w.make('A', LOOPBACK_PHRASES[0], SEED_A, { measured: { exclusive: o.memoryReads }, ...(idb ? { idb } : {}) })
  track(A)
  const peersOf: Met[] = []
  for (let i = 0; i < o.peers; i++) {
    progress(`meeting ${i + 1} of ${o.peers}`)
    peersOf.push(await meet(w, A, i, o))
  }
  // the first `pending` people go offline; A's messages to them stay at the mediator, undelivered
  const open: string[] = []
  for (const p of peersOf.slice(0, o.pending)) {
    const phone = p.phone!
    progress(`writing to ${phone.id} offline`)
    w.nets.get(phone)!.setOnline(false)
    phone.platform.network.set('offline')
    p.offline = true
    for (let m = 0; m < PENDING_MSGS; m++) open.push(succeeded(await A.port.trust.send(`c:${p.id}`, `pending ${m} from A`, `p-${phone.id}-${m}`).done, `A's message ${m} to ${phone.id} (offline)`).messageId)
  }
  await w.settle()
  const meta: StockMeta = { peers: peersOf.map(({ index, id, offline, seed }) => ({ index, id, offline, seed })), open, seedA: SEED_A }
  return { A, peersOf, meta }
}

/** the store's value is published (not loading) */
const published = (s: { get(): { status: string }; subscribe(cb: () => void): () => void }): Promise<void> =>
  new Promise((resolve) => {
    if (s.get().status !== 'loading') return resolve()
    const off = s.subscribe(() => {
      if (s.get().status === 'loading') return
      off()
      resolve()
    })
  })

/** A reopened on its databases, as the app starts cold: a new port on its simulated device, the runtime
 *  booted, the vault opened, the holder opened, until the first published models (`done`); then until the
 *  phones came to rest (`rest`). The probe counts from the reopening on. The A made is told to `track` before
 *  anything else is waited for: a failure from here on leaves no A open that the cleanup does not know. */
async function coldOpen(w: World, o: Options, existing: { device: FakeDevice; entropyUsed: EntropyUsed }, idb: IDBFactory, track: (A: LoopbackDevice) => void, holderOpener?: HolderOpener): Promise<{ A: LoopbackDevice; open: ColdOpen }> {
  w.probe.reset()
  w.probe.mark('open.start')
  const start = performance.now()
  const r = await timed(async () => {
    const A = await w.make('A', LOOPBACK_PHRASES[0], SEED_A, { measured: { exclusive: o.memoryReads, ...(holderOpener ? { holderOpener } : {}) }, existing, idb })
    track(A)
    await published(A.port.stores.contacts)
    return A
  })
  w.probe.mark('open.done')
  const atDone = w.probe.snapshot()
  await w.settle()
  w.probe.mark('open.rest')
  return { A: r.value, open: { ms: r.ms, block: r.block, restMs: performance.now() - start, atDone, atRest: w.probe.snapshot() } }
}

/** The measured cold open of A, on the holder the run asks for. On either holder A opens twice: the first
 *  opening does what only a first one has to and stores it (a migration of the state to the current codec, on rows
 *  the copy of the one value) and is not measured; the second finds it done, as every later start would. */
async function measuredOpen(
  w: World,
  o: Options,
  existing: { device: FakeDevice; entropyUsed: EntropyUsed },
  idb: IDBFactory,
  progress: (s: string) => void,
  track: (A: LoopbackDevice) => void,
): Promise<{ A: LoopbackDevice; open: ColdOpen; holder: 'one' | 'rows'; source: string[] }> {
  const holder = o.holder === 'rows' ? 'rows' : 'one'
  const copies: RowsConversion[] = []
  const opener = holder === 'rows' ? holderOnRows({ keyRange: idb instanceof FakeIDBFactory ? (FakeIDBKeyRange as unknown as typeof IDBKeyRange) : globalThis.IDBKeyRange, onConversion: (c) => void copies.push(c) }) : undefined
  progress(holder === 'rows' ? 'copying the one value of A into rows' : 'opening A before the measured opening')
  const first = (await coldOpen(w, o, existing, idb, track, opener ?? holderMigrated())).A
  await first.port.runtime.lock('user')
  await w.settle()
  w.retire(first)
  progress(holder === 'rows' ? 'cold open of A on rows' : 'cold open of A')
  // on from where the first opening left the device's entropy: no value is drawn twice
  const opened = await coldOpen(w, o, { device: first.device, entropyUsed: first.entropyUsed() }, idb, track, opener)
  if (holder === 'one') return { ...opened, holder, source: [] }
  const [c] = copies
  if (!c || copies.length !== 1) throw new Error(`holder=rows: the one value was copied ${copies.length} times, expected once, before the measured opening`)
  return {
    ...opened,
    holder,
    source: [`one value of A copied into rows by an opening before the measured one: ${c.rows} rows in ${c.commits} commits, ${c.bytes} bytes, codec ${c.codecBefore} → ${c.codecAfter}; read ${ms(c.readMs)}, migrated ${ms(c.migrateMs)}, written ${ms(c.writeMs)}`],
  }
}

/** The page's hand-over through `window` (scripts/measure-gestures.mjs). Out: waits until the driver took
 *  every line. In: feeds the reader each line the driver pushes; a refused line, a failed end or the
 *  driver's `fail` close the reader and end the run with the reason. */
export function pageStockIo(progress: (s: string) => void): StockIo {
  return {
    async give(lines) {
      let n = 0
      let release: () => void = () => undefined
      const taken = new Promise<void>((r) => (release = r))
      window.__wotStockOut = {
        async next() {
          const x = await lines.next()
          if (x.done) return null
          n++
          if (n % 50 === 0) progress(`snapshot: ${n} lines read`)
          return x.value
        },
        done: () => release(),
      }
      progress('snapshot ready: waiting for the driver to read it')
      try {
        await taken
      } finally {
        delete window.__wotStockOut
      }
    },
    async take(reader) {
      let n = 0
      const result = new Promise<Restored>((resolve, reject) => {
        window.__wotStockIn = {
          async push(line) {
            try {
              await reader.push(line)
            } catch (e) {
              reject(e)
              throw e
            }
            n++
            if (n % 50 === 0) progress(`restoring the snapshot: ${n} lines`)
          },
          end() {
            try {
              resolve(reader.end())
            } catch (e) {
              reject(e)
            }
          },
          fail: (reason) => {
            reader.dispose()
            reject(new Error(reason))
          },
        }
      })
      progress('waiting for the driver to hand over the snapshot')
      try {
        return await result
      } finally {
        reader.dispose()
        delete window.__wotStockIn
      }
    },
  }
}

/** What the stock comes with into the measurement, however it came to be. */
interface Ready {
  readonly source: string[]
  readonly setupMs: number
  readonly stateBytes: number
  readonly checked: Checked
  readonly open: ColdOpen
  readonly holder: 'one' | 'rows'
}

/** The one way a snapshot enters a run, for `load` and `grow` alike: the reader checks every line
 *  (stock-snapshot.ts), its databases are restored, the kept phones reopened, the size of A's restored state
 *  compared with the header's, A opened cold, and the stock check run on it against the header's counts.
 *  Only a stock that passed all of it is measured or grown. */
async function restoreStock(o: Options, idb: IDBFactory | null, probe: MemoryPerfProbe, progress: (s: string) => void, track: (A: LoopbackDevice) => void, io: StockIo) {
  const t0 = performance.now()
  // A's databases into the run's scope (or a fresh in-memory IndexedDB), each kept phone's into a fresh
  // in-memory one; the clock and the mediator double as they were
  const idbA = idb ?? (new FakeIDBFactory() as unknown as IDBFactory)
  const restored = await io.take(snapshotReader({ codec: HOLDER_CODEC, idbFor: (owner) => (owner === 'A' ? idbA : (new FakeIDBFactory() as unknown as IDBFactory)) }))
  const h = restored.header
  const restoreMs = performance.now() - t0
  const w = world(mediatorDouble(DOUBLE_DID, () => Date.now(), { restore: restored.mediator, log: false }), virtualClock(restored.clock, 'UTC'), probe)
  const a = restored.devices.find((d) => d.owner === 'A')!
  const stateBytes = await sealedStateBytes(idbA, holderDbName(a.device.vault.stores.meta.get('active') as string))
  if (stateBytes !== h.stateBytes) throw new Error(`the restored state of A has ${stateBytes} bytes, the header says ${h.stateBytes}`)
  progress('reopening the contacts the gestures go to')
  const live: { index: number; phone: LoopbackDevice }[] = []
  for (const d of restored.devices) {
    if (d.owner === 'A') continue
    live.push({ index: Number(d.owner.slice(1)), phone: await w.make(d.owner, '', d.seed, { idb: d.idb, existing: { device: d.device, entropyUsed: d.entropy } }) })
  }
  await w.settle()
  // a stock that grows is built on the one value, which its snapshot is taken of: rows only once it stands
  const opened = await measuredOpen(w, o.grow === undefined ? o : { ...o, holder: 'one' }, { device: a.device, entropyUsed: a.entropy }, idbA, progress, track)
  const counts = { peers: h.peers, msgs: h.msgs, pending: h.pending }
  const checked = checkStock(opened.A, counts, restored.meta, probe)
  sameStock(checked.counts, h.check, 'the one the snapshot was taken of')
  const source = [
    `stock: from the snapshot ${o.stock}, built ${h.at} in ${sessionsText(h.sessions)} (holder codec ${h.codec}); restored here in ${(restoreMs / 1000).toFixed(1)} s`,
    ...(restored.note ? [restored.note] : []),
    ...opened.source,
  ]
  return { w, A: opened.A, restored, live, counts, ready: { source, setupMs: h.setupMs, stateBytes, checked, open: opened.open, holder: opened.holder } satisfies Ready }
}

const sessionsText = (sessions: readonly StockSession[]) =>
  sessions.map((s) => `${s.from}→${s.to} contacts ${(s.ms / 1000).toFixed(1)} s (app ${s.build || 'unknown'}, library ${s.lib || 'unknown'}, ${s.at})`).join('; ')

/** `idb`: the factory of A (the run's scope of the browser's IndexedDB); the in-memory one when null */
export async function run(o: Options, idb: IDBFactory | null, view: HTMLElement | null, progress: (s: string) => void, track: (A: LoopbackDevice) => void, io: StockIo): Promise<Outcome> {
  if (!globalThis.crypto?.subtle) throw new Error('no WebCrypto here: open the page over https or as localhost (see README)')
  const probe = createPerfProbe()
  const t0 = performance.now()
  if (o.stock) {
    const r = await restoreStock(o, idb, probe, progress, track, io)
    const h = r.restored.header
    if (o.grow === undefined) return finish(r.w, o, r.A, r.restored.meta, r.live, view, progress, r.ready)
    if (o.grow <= r.ready.checked.found.peers) throw new Error(`grow=${o.grow}: the stock has ${r.ready.checked.found.peers} contacts already`)
    // the stock grows: A meets more phones, as in a build; the contacts already offline stay so
    const t1 = performance.now()
    const peersOf: Met[] = r.restored.meta.peers.map((p) => ({ ...p, id: p.id as ContactId, phone: r.live.find((l) => l.index === p.index)?.phone ?? null }))
    for (let i = r.counts.peers; i < o.grow; i++) {
      progress(`meeting ${i + 1} of ${o.grow}`)
      peersOf.push(await meet(r.w, r.A, i, { ...o, msgs: r.counts.msgs }))
    }
    await r.w.settle()
    const session: StockSession = { from: r.counts.peers, to: o.grow, at: new Date().toISOString(), build: o.build ?? '', lib: o.lib ?? '', ms: performance.now() - t1 }
    const meta: StockMeta = { ...r.restored.meta, peers: peersOf.map(({ index, id, offline, seed }) => ({ index, id, offline, seed })) }
    return closeAndMeasure(r.w, { ...o, ...r.counts, peers: o.grow }, r.A, peersOf, meta, [...h.sessions, session], [...r.ready.source, `stock grown here from ${r.counts.peers} to ${o.grow} contacts in ${(session.ms / 1000).toFixed(1)} s`], view, progress, track, io)
  }
  // the stock built in this run
  // no logs of every frame: a build of hundreds of contacts would keep a copy of each in memory
  const w = world(mediatorDouble(DOUBLE_DID, () => Date.now(), { log: false }), virtualClock(Date.now(), 'UTC'), probe)
  const built = await build(w, o, idb, progress, track)
  const session: StockSession = { from: 0, to: o.peers, at: new Date().toISOString(), build: o.build ?? '', lib: o.lib ?? '', ms: performance.now() - t0 }
  return closeAndMeasure(w, o, built.A, built.peersOf, built.meta, [session], [`stock: built in this run, setup ${(session.ms / 1000).toFixed(1)} s`], view, progress, track, io)
}

/** After a build or a growth: the stock check on A as it built; every phone closes (locked, as when the app
 *  is closed); only the contacts the gestures go to that are online stay in the run, reopened; A is reopened
 *  cold and checked again against the counts before. A snapshot (`save`) keeps exactly these, taken while
 *  all are closed: the measurement from here on is the same whether the stock was built now or restored. */
async function closeAndMeasure(
  w: World,
  o: Options,
  builtA: LoopbackDevice,
  peersOf: readonly Met[],
  meta: StockMeta,
  sessions: readonly StockSession[],
  source: string[],
  view: HTMLElement | null,
  progress: (s: string) => void,
  track: (A: LoopbackDevice) => void,
  io: StockIo,
): Promise<Outcome> {
  const { probe } = w
  const before = checkStock(builtA, o, meta, probe)
  progress('closing the phones')
  const keep = new Set(keptIndices(meta.peers))
  const phones = peersOf.flatMap((p) => (p.phone ? [p.phone] : []))
  for (const p of [builtA, ...phones]) await p.port.runtime.lock('user')
  await w.settle()
  for (const p of phones) w.retire(p)
  w.retire(builtA)
  const stateBytes = await sealedStateBytes(builtA.idb, holderDbName(builtA.ns))
  const kept = peersOf.filter((p) => keep.has(p.index)).map((p) => {
    if (!p.phone) throw new Error(`the contact P${p.index} the gestures go to is not in the run`)
    return { ...p, phone: p.phone }
  })
  const setupMs = sessions.reduce((t, s) => t + s.ms, 0)
  if (o.save) {
    const devices = [builtA, ...kept.map((p) => p.phone)].map((d) => ({
      owner: d.id,
      seed: d.seed,
      entropy: d.entropyUsed(),
      device: d.device,
      idb: d.idb,
      databases: [holderDbName(d.ns), appDbName(d.ns)],
    }))
    // the header describes the stock as checked now (the counts found), with every session that built it
    const header = {
      build: o.build ?? '',
      lib: o.lib ?? '',
      codec: HOLDER_CODEC,
      peers: before.found.peers,
      msgs: before.found.msgs,
      pending: before.found.pending,
      check: before.counts,
      stateBytes,
      setupMs,
      sessions,
      at: new Date().toISOString(),
      userAgent: navigator.userAgent,
    }
    await io.give(snapshotLines(header, { clock: w.clock.now(), mediator: w.med.dump(), meta }, devices))
    source.push('stock handed to the driver as a snapshot')
  }
  progress('reopening the contacts the gestures go to')
  const live: { index: number; phone: LoopbackDevice }[] = []
  for (const p of kept) live.push({ index: p.index, phone: await w.make(p.phone.id, '', p.seed, { idb: p.phone.idb, existing: { device: p.phone.device, entropyUsed: p.phone.entropyUsed() } }) })
  await w.settle()
  const opened = await measuredOpen(w, o, { device: builtA.device, entropyUsed: builtA.entropyUsed() }, builtA.idb, progress, track)
  const checked = checkStock(opened.A, o, meta, probe)
  sameStock(checked.counts, before.counts, 'the one built')
  return finish(w, o, opened.A, meta, live, view, progress, { source: [...source, ...opened.source], setupMs, stateBytes, checked, open: opened.open, holder: opened.holder })
}

/** The result's stock lines, then the three gestures (unless only the stock was asked for). The counts in the
 *  result are the ones the stock check found on the reopened A. */
async function finish(w: World, o: Options, A: LoopbackDevice, meta: StockMeta, live: readonly { index: number; phone: LoopbackDevice }[], view: HTMLElement | null, progress: (s: string) => void, r: Ready): Promise<Outcome> {
  const stock = [...r.checked.lines, `state of A: ${r.stateBytes} bytes of JSON text (UTF-8), from its sealed holder row`]
  const base = { counts: r.checked.found, holder: r.holder, source: r.source, setupMs: r.setupMs, stock, open: r.open }
  if (o.only || !view) return { ...base, gestures: [] }
  return { ...base, gestures: await measureGestures(w, A, meta, live, view, progress) }
}

/** The three gestures on A: show code, give trust, send message. */
async function measureGestures(w: World, A: LoopbackDevice, meta: StockMeta, live: readonly { index: number; phone: LoopbackDevice }[], view: HTMLElement, progress: (s: string) => void): Promise<Gesture[]> {
  const { clock, probe, settle } = w
  const offline = new Set(meta.peers.filter((p) => p.offline).map((p) => p.id))
  const targets = targetsOf(meta.peers).map((p) => ({ id: p.id as ContactId, phone: live.find((l) => l.index === p.index)?.phone ?? null }))
  for (const t of targets) if (!offline.has(t.id) && !t.phone) throw new Error(`the contact ${t.id} the gestures go to is online but not in the run`)
  const measure = async <T,>(
    label: string,
    to: ContactId | null,
    fn: (start: number) => Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }>,
    show?: (value: T) => Promise<() => void>,
    /** a gesture whose screen shows it while it runs (the message): read after rest, its `visible` in
     *  `performance.now()` time, and the phase shown then */
    watched?: () => Promise<{ visible?: number; phase?: string }>,
  ): Promise<Run> => {
    const where = to === null ? null : offline.has(to) ? 'offline' : 'online'
    label = `${label}${where === 'offline' ? ' (offline)' : ''}`
    progress(label)
    await settle()
    probe.reset()
    probe.mark('gesture.start', label)
    const at: { done?: PerfSnapshot; ms?: number; visible?: number; start?: number; remove?: () => void } = {}
    let res: Awaited<ReturnType<typeof timed<Awaited<ReturnType<typeof fn>>>>>
    try {
      res = await timed(async () => {
        const start = performance.now()
        at.start = start
        const result = await fn(start)
        at.ms = performance.now() - start
        probe.mark('gesture.done', result.ok ? 'ok' : 'failed')
        at.done = probe.snapshot()
        if (show && result.ok) {
          at.remove = await show(result.value)
          at.visible = performance.now() - start
        }
        return result
      })
    } finally {
      at.remove?.()
    }
    succeeded(res.value, label)
    await settle()
    probe.mark('gesture.rest')
    // the screen's two frames may end after the device is at rest: waited for here, after the rest mark
    const seen = await watched?.()
    if (watched && seen?.visible === undefined) throw new Error(`${label}: the message did not show in the conversation in time`)
    if (seen?.visible !== undefined) at.visible = seen.visible - at.start!
    return { label, where, ms: at.ms!, block: res.block, ...(at.visible === undefined ? {} : { visible: at.visible }), ...(seen?.phase === undefined ? {} : { visiblePhase: seen.phase }), atDone: at.done!, atRest: probe.snapshot() }
  }
  // the real component in a container of the page, then two frames: the code is painted. Returns its
  // removal, which the measurement runs after taking the time
  const showQr = async (value: { qr: string }): Promise<() => void> => {
    const root = createRoot(view)
    const remove = () => {
      root.unmount()
      view.replaceChildren()
    }
    try {
      flushSync(() => root.render(<QrCode value={value.qr} label="connection code" tooLarge="code too large" />))
      if (!view.querySelector('svg')) throw new Error('show code: the QR component drew no code')
      await frame()
      await frame()
      return remove
    } catch (e) {
      remove()
      throw e
    }
  }
  const showRuns: Run[] = []
  for (let i = 0; i < RUNS; i++) showRuns.push(await measure(`show code #${i + 1}`, null, () => A.port.trust.showCard().done, showQr))
  const trustRuns: Run[] = []
  for (const [i, t] of targets.entries()) trustRuns.push(await measure(`give trust #${i + 1}`, t.id, () => A.port.trust.giveTrust(t.id).done))
  const sendRuns: Run[] = []
  // the message as a person sends it: the real conversation screen of A, the text typed into its composer, the
  // send button tapped (useDraft, as in the app); `visible` when the new text is in the thread and two frames
  // passed, the phase shown then, and each change of the shown phase on the timeline until rest
  for (const [i, t] of targets.entries()) {
    // a minute later than what came before, as a person writes (its effects settle before the measurement):
    // own messages of the same millisecond have no fixed order in the thread, and the delivery line stands
    // under the last of a run
    clock.advance(60_000)
    const text = `measured message ${i + 1} ${Math.random().toString(36).slice(2, 8)}`
    const screen = await conversationScreen(A, `c:${t.id}` as ConversationKey, view, text, probe)
    try {
      sendRuns.push(await measure(`send message #${i + 1}`, t.id, () => screen.tap(), undefined, screen.seen))
    } finally {
      screen.remove()
    }
  }
  return [
    { name: 'show code', note: 'until the result, and until the real QR component is on screen (visible)', runs: showRuns },
    { name: 'give trust', note: 'until the result only: no screen of the app is rendered here', runs: trustRuns },
    { name: 'send message', note: 'until the result, and until the new message shows in the real conversation screen (visible), sent from its composer', runs: sendRuns },
  ]
}

/** The run, and after it (also after a failure, also one while A was set up) the cleanup of A's
 *  databases in the browser's IndexedDB. With idb=real A works under a prefix of this run (measure-scope.ts),
 *  made before A opens anything: the run never opens, lists or deletes a database outside it. A is locked
 *  when it was set up (its session closes its databases), then every database under the prefix is
 *  deleted, and leftovers of aborted measurement runs (older prefixes whose run no longer holds its lock).
 *  What the cleanup did is part of the result, a failed deletion included. */
export async function runAndClean(o: Options, view: HTMLElement, progress: (s: string) => void): Promise<{ outcome: Outcome; cleanup: string[] }> {
  const scope = o.realIdb ? measureScope(globalThis.indexedDB) : null
  let A: LoopbackDevice | null = null
  const clean = async (): Promise<string[]> => {
    if (!scope) return ['IndexedDB of A: in memory (fake-indexeddb), nothing to delete']
    const out: string[] = []
    const a: LoopbackDevice | null = A
    if (a) await a.port.runtime.lock('user').catch((e: unknown) => out.push(`locking A failed: ${e instanceof Error ? e.message : String(e)}`))
    const { own, stale, alive } = await scope.clean(5000)
    scope.release()
    const list = (ds: typeof own) => ds.map((d) => `${d.name} ${d.result}`).join(', ')
    out.push(`databases of this run (prefix ${scope.prefix}) deleted: ${own.length > 0 ? list(own) : 'none were made'}`)
    if (stale.length > 0) out.push(`databases of aborted measurement runs deleted: ${list(stale)}`)
    if (alive.length > 0) out.push(`databases of older measurement runs still running, kept: ${alive.join(', ')}`)
    return out
  }
  let outcome: Outcome
  try {
    outcome = await run(o, scope?.idb ?? null, view, progress, (d) => (A = d), pageStockIo(progress))
  } catch (e) {
    const cleanup = await clean().catch((c: unknown) => [`cleanup failed: ${c instanceof Error ? c.message : String(c)}`])
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n${cleanup.join('\n')}`)
  }
  return { outcome, cleanup: await clean() }
}

const ms = (x: number) => `${Math.round(x)} ms`
const visibleText = (x: Run) => (x.visible === undefined ? '' : `, visible ${ms(x.visible)}${x.visiblePhase === undefined ? '' : ` (shown: ${x.visiblePhase})`}`)

export function resultText(
  r: { outcome: Outcome; cleanup: readonly string[] },
  env: Options & { userAgent: string; cores: number; at: string; build: string },
): string {
  const { outcome } = r
  const c = outcome.counts
  const op = outcome.open
  const lines = [
    'WoT v3 gesture measurement',
    `${c.peers} contacts, ${c.msgs} messages each way per contact, ${c.pending} contacts offline with ${PENDING_MSGS} messages each; IndexedDB of A: ${env.realIdb ? 'the browser\'s' : 'in memory (fake-indexeddb)'}; setup ${(outcome.setupMs / 1000).toFixed(1)} s`,
    ...outcome.source,
    `holder of A: ${outcome.holder === 'rows' ? 'rows over the IndexedDB record store (holder=rows)' : 'the one value (holder=one)'}`,
    // the record store has neither mode: `reads` is the one-value store's
    ...(outcome.holder === 'rows' ? [] : [`store reads of A: ${env.memoryReads ? 'from memory (exclusive)' : 'row check per read'}`]),
    ...outcome.stock,
    '',
    'cold open of A (a new port on its simulated device and databases: runtime booted, vault opened with the harness passphrase (fake vault, 1000 PBKDF2 rounds, not the app\'s), holder opened, until the first published models; the contacts the gestures go to were reopened before)',
    '  measured: the second opening of A on its closed databases; the first, on the same holder, was not measured (it does a codec migration, on rows the copy of the one value)',
    `  done     ${ms(op.ms)}, longest block ${ms(op.block)}; until rest ${ms(op.restMs)}`,
    `  store.commit.chars until done ${op.atDone.counts['store.commit.chars'] ?? 0}, until rest ${op.atRest.counts['store.commit.chars'] ?? 0}`,
    ...breakdownText(op.atDone).map((l) => `  until done ${l}`),
    ...breakdownText(op.atRest).map((l) => `  until rest ${l}`),
    '',
  ]
  if (outcome.gestures.length === 0) lines.push('gestures: not measured (only=stock)')
  for (const g of outcome.gestures) {
    lines.push(`${g.name} (${g.runs.length}×; ${g.note})`)
    // online and offline apart: the work after the act differs (delivery and receipt, or none)
    for (const where of [null, 'online', 'offline'] as const) {
      const runs = g.runs.filter((x) => x.where === where)
      if (runs.length === 0) continue
      const head = where === null ? '' : `${where} `
      const done = spreadText(runs.map((x) => x.ms))
      const visible = spreadText(runs.flatMap((x) => (x.visible === undefined ? [] : [x.visible])))
      const block = spreadText(runs.map((x) => x.block))
      if (done) lines.push(`  ${head}done     ${done}`)
      if (visible) lines.push(`  ${head}visible  ${visible}`)
      if (block) lines.push(`  ${head}longest block ${block}`)
      // the characters A's holder commits wrote (store.commit.chars, summed over the commits of a run)
      const chars = (snap: 'atDone' | 'atRest') => runs.map((x) => x[snap].counts['store.commit.chars'] ?? 0)
      lines.push(`  ${head}commit chars until done ${chars('atDone').join(', ')}; until rest ${chars('atRest').join(', ')}`)
    }
    const first = g.runs[0]
    const phases = phaseTally(g.runs.flatMap((x) => (x.visiblePhase === undefined ? [] : [x.visiblePhase])))
    if (phases) lines.push(`  phase shown at visible: ${phases}`)
    if (first) lines.push(`  first run (${first.label}): done ${ms(first.ms)}${visibleText(first)}, longest block ${ms(first.block)}`)
  }
  lines.push(
    '',
    'per run, what the adapter of A did, until done and until rest (done included). Counters count what started, spans what ended; spans overlap and are no split of the total.',
    'holder.call counts write-gate calls (gate.run), not holder methods: their spans overlap and include waiting; sync.holderReads counts the snapshots the sync read its views from (holder.views()).',
  )
  for (const g of outcome.gestures)
    for (const x of g.runs) {
      lines.push(`${x.label}: done ${ms(x.ms)}${visibleText(x)}, longest block ${ms(x.block)}`)
      for (const l of breakdownText(x.atDone)) lines.push(`  until done ${l}`)
      if (JSON.stringify([x.atRest.counts, x.atRest.spans]) === JSON.stringify([x.atDone.counts, x.atDone.spans])) lines.push('  until rest: nothing more')
      else for (const l of breakdownText(x.atRest)) lines.push(`  until rest ${l}`)
    }
  lines.push(
    '',
    'timelines of the first and the last run of each gesture, until rest: +<ms from the start of the run> <event> <detail>.',
    'call.start/call.end: a holder call through the write gate (#number, label; the end names the holder methods it called). Calls run side by side; the indent is the number of calls open, not the call an event belongs to.',
    'store.read/store.commit name the holder call whose step the library runs (its queue runs one step at a time, in the order the methods were called). holder.events: the events of a commit, by kind.',
    'sync.ask: who asked for a sync and whether it joined one already asked for; sync.queued.end: the serial queue reached it; sync.quiet: it waits until no holder call runs; sync.wait.end: it starts.',
    'ui.message.shown: the new message is in the conversation screen (with the phase the model gives it); ui.message.visible: two frames later (with the phase shown then); ui.message.phase: each phase shown, from the screen\'s updates.',
  )
  lines.push('', 'timeline of the cold open of A, until rest:')
  for (const l of timelineText(op.atRest.timeline, op.atRest.dropped, 'open.rest')) lines.push(`  ${l}`)
  for (const g of outcome.gestures) {
    const picked = g.runs.length > 1 ? [g.runs[0]!, g.runs[g.runs.length - 1]!] : g.runs
    for (const x of picked) {
      lines.push('', `timeline ${x.label}:`)
      for (const l of timelineText(x.atRest.timeline, x.atRest.dropped, 'gesture.rest')) lines.push(`  ${l}`)
      if (g.name === 'send message') for (const l of commitTableText(commitRows(x.atRest.timeline))) lines.push(`  ${l}`)
    }
  }
  lines.push('', ...r.cleanup, `build: ${env.build}`, `cores (hardwareConcurrency): ${env.cores}`, `user agent: ${env.userAgent}`, `at: ${env.at}`)
  return lines.join('\n')
}

/** the app commit and library version of the harness build this page was served from */
async function servedBuild(): Promise<{ build: string; lib: string }> {
  try {
    const r = await fetch(new URL('harness-build.json', location.href))
    const j = (await r.json()) as { build?: unknown; lib?: unknown }
    if (r.ok && typeof j.build === 'string' && typeof j.lib === 'string') return { build: j.build, lib: j.lib }
  } catch {
    // a build without it (older than the file): named unknown, never guessed
  }
  return { build: 'unknown', lib: 'unknown' }
}

export function GestureMeasure() {
  const q = new URLSearchParams(location.search)
  const counts = useMemo(() => {
    try {
      return { ...measureCounts(q), holder: measureHolder(q) }
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
    // the query does not change while the page is open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const { peers, msgs, pending, holder } = typeof counts === 'string' ? { peers: 0, msgs: 0, pending: 0, holder: 'one' as const } : counts
  const realIdb = (q.get('idb') ?? 'real') !== 'fake'
  const memoryReads = (q.get('reads') ?? 'memory') !== 'row'
  const [state, setState] = useState<{ name: 'running'; step: string } | { name: 'done'; text: string } | { name: 'failed'; reason: string }>({ name: 'running', step: 'starting' })
  const [copied, setCopied] = useState<boolean | null>(null)
  const clipboard = useMemo(() => webClipboard(webClock), [])
  const [view, setView] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!view) return
    // counts that are no whole numbers within their bounds, an unknown holder: nothing is set up
    if (typeof counts === 'string') {
      setState({ name: 'failed', reason: counts })
      return
    }
    let cancelled = false
    let env: Parameters<typeof resultText>[1] | null = null
    const stock = q.get('stock')
    if (stock === '') {
      setState({ name: 'failed', reason: 'stock=: a snapshot needs a name' })
      return
    }
    const grow = q.get('grow')
    if (grow !== null && (!/^\d+$/.test(grow) || Number(grow) < 1 || Number(grow) > MAX_PEERS || stock === null)) {
      setState({ name: 'failed', reason: `grow=${grow}: a whole number from 1 to ${MAX_PEERS} is expected, with stock=<name>` })
      return
    }
    const only = q.get('only')
    if (only !== null && only !== 'stock') {
      setState({ name: 'failed', reason: `only=${only}: only=stock is known` })
      return
    }
    // a hidden page is throttled: the screen is kept on while the run lasts, and a run during which the
    // page was hidden anyway is reported as not valid instead of showing its numbers
    const seen = watchVisibility(document)
    type Lock = { release(): Promise<void> }
    const locks = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<Lock> } }).wakeLock
    let lock: Lock | null = null
    let ended = false
    // a lock granted after the end of the run (the request may resolve late) is released at once
    const keepAwake = () => {
      if (document.visibilityState === 'visible')
        void locks?.request('screen').then(
          (l) => {
            if (ended) void l.release().catch(() => undefined)
            else lock = l
          },
          () => undefined,
        )
    }
    keepAwake()
    // the browser drops the lock when the page is hidden; it is taken again when the page is back
    document.addEventListener('visibilitychange', keepAwake)
    const end = () => {
      ended = true
      seen.stop()
      document.removeEventListener('visibilitychange', keepAwake)
      void lock?.release().catch(() => undefined)
    }
    const throttled = () => (seen.hidden() > 0 ? `the page was hidden ${seen.hidden()} time(s) during the run (screen off, phone locked or tab in the background): the browser throttles a hidden page, so these numbers are not a measurement. Keep the phone unlocked and this tab in front, then reload.` : null)
    // what the served harness build is (harness-build.json, written by vite.config.ts with the bundle, or
    // by the dev server from the checkout it serves): the snapshot's header and the result name it
    void servedBuild()
      .then((served) => {
        const o: Options = { peers, msgs, pending, realIdb, memoryReads, holder, save: q.get('save') === '1', stock, ...(grow === null ? {} : { grow: Number(grow) }), only: only === 'stock', build: served.build, lib: served.lib }
        env = { ...o, userAgent: navigator.userAgent, cores: navigator.hardwareConcurrency, at: new Date().toISOString(), build: `${served.build} (library ${served.lib})` }
        return runAndClean(o, view, (step) => !cancelled && setState({ name: 'running', step }))
      })
      .then(
        (r) => {
          const why = throttled()
          // a run not valid still reports what its cleanup did
          if (!cancelled) setState(why ? { name: 'failed', reason: `${why}\n${r.cleanup.join('\n')}` } : { name: 'done', text: resultText(r, env!) })
        },
        (e: unknown) => !cancelled && setState({ name: 'failed', reason: `${e instanceof Error ? e.message : String(e)}${throttled() ? ` (${throttled()})` : ''}` }),
      )
      .finally(end)
    return () => {
      cancelled = true
      end()
    }
    // runs once per page load, once the container of the code is there
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 16, maxWidth: 640 }}>
      <h1 style={{ fontSize: 20 }}>Gesture measurement</h1>
      {state.name === 'running' ? <p role="status">Running: {state.step}…</p> : null}
      {state.name === 'failed' ? (
        <p role="alert" style={{ whiteSpace: 'pre-wrap' }}>
          Failed: {state.reason}
        </p>
      ) : null}
      {state.name === 'done' ? (
        <>
          <pre id="result" style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{state.text}</pre>
          <button type="button" onClick={() => void clipboard.copy(state.text).then(setCopied)}>
            Copy result
          </button>
          {copied === null ? null : <span> {copied ? 'copied' : 'copy failed'}</span>}
        </>
      ) : null}
      <div ref={setView} style={{ maxWidth: 380 }} />
    </main>
  )
}

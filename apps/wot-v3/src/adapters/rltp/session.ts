// One opening of a holder (architecture §3.1, §2.1 rules 7 and 9): holder store and app-db of a
// namespace, the write gate of its generation, the serial sync (one snapshot, ingest, publish), timers,
// transport, and the command service with the intent journal (§3.4). The host (host.ts) creates one
// per HolderHost.open and drives its shutdown phases.

import { cardOk, CHALLENGE_MAX_AGE, createHolder, CryptoUnavailableError, InfraError, sharedConnect as sc } from '@real-life/trust-protocol'
import type { ActResult, ContactView, DeliveryReport, GroupView, PendingJoinView, Holder, HolderEvent, HolderOptions, ProfileView, PromptView, ReceiveResult, RetryPolicy, SharedConnectView, Via } from '@real-life/trust-protocol'
import { concludable } from '@real-life/trust-protocol/adapters/vti-mediator'
import type { ActId, AppError, AppEvent, BackRead, CardPreview, ConnectionId, ContactId, DecisionResolution, EncounterOutcome, IntentHandle, LoginAnswer, LoginServiceView, MessageId, Result } from '../../port'
import { revision, writableStore, type ReadStore } from '../../port'
import type { DiagnosticEntry } from '../../port/diagnostics'
import type { ClockPort, EntropyPort } from '../../platform/ports'
import { ACTS, ownMessageLine, proposalValidUntil, type ActContext, type ActOutcome, type ActSpec } from './acts'
import { carrierOffer, journaledOffer } from './carrier-offer'
import { compareOrder, sentCardOf, EMPTY_ENCOUNTERS, EMPTY_LEDGER, KV, orderKey, type DisplayedCards, type EncounterCache, type Ledger, type LogLine, type MessageLine, type ReadMarks } from './app-data'
import { idbAppDb, type AppDb, type AppWrite } from './app-db'
import { decodeCardLink } from './card-link'
import { mapActError, TRANSIENT_REFUSALS } from './errors'
import { createGate, GateClosedError, type Gate } from './gate'
import { applyEncounterEvents, connectedContact, heldByBlock, ingest, statusFinal } from './ingest'
import { DONE_RETENTION_MS, isOpen, RETRY_HORIZON_MS, type IntentRecord } from './journal'
import { project, relayCache, type ProjectionInput, type ReadModels } from './projection'
import { inSpan, mark, startSpan, type PerfProbe } from './perf'
import { createSealer, type Sealer } from './sealed'
import { createSharedConnectCarriage, type SharedConnectCarriage } from './shared-connect-carriage'
import { keysFromRootIkm } from './keys'
import { loginDesk, loginTransport, servicesOf, type LoginDesk } from './login'
import { LOGIN_APP_LINK } from '../../lib/login-link'
import { idbHolderStore } from './store-idb'
import { stockReport } from './stock-report'
import { entryDedupe, entryIds, entryInput, entryKey, type Entries } from './entries'
import { challengeEnd, challengeOpen, depositKey, DRAIN_LIMIT_MS, type AnyLease, type Carriage, type CarrierOpening, type DisplayedCard } from './transport'

export const holderDbName = (ns: string) => `wot-v3-holder-${ns}`
export const appDbName = (ns: string) => `wot-v3-app-${ns}`

/** a commit's events by kind for the probe's timeline (`delivery.status` with its status): no contents, no ids */
export function eventKinds(events: readonly HolderEvent[]): string {
  if (events.length === 0) return 'no events'
  const kinds = new Map<string, number>()
  for (const e of events) {
    const status = (e as { status?: unknown }).status
    const k = e.type === 'delivery.status' && typeof status === 'string' ? `${e.type}:${status}` : e.type
    kinds.set(k, (kinds.get(k) ?? 0) + 1)
  }
  return [...kinds].map(([k, n]) => (n > 1 ? `${k}×${n}` : k)).join(' ')
}

export interface SessionDeps {
  readonly ns: string
  readonly generation: number
  readonly idb: IDBFactory
  readonly rootIkm: Uint8Array
  readonly dek: Uint8Array
  readonly clock: ClockPort
  readonly entropy: EntropyPort
  /** this opening's lease of the device transport (TRANSPORT.md): it never throws */
  readonly transport: AnyLease
  readonly anchorShort: string
  readonly retry?: Partial<RetryPolicy>
  readonly subtle?: SubtleCrypto
  /** fault switches of tests and the harness (architecture §3.2 FaultSwitches.killAt) */
  readonly faults?: RltpFaults
  /** the ceremony a shown code starts (RltpPortDeps.ceremony); 'shared-connect' when absent */
  readonly ceremony?: 'shared-connect' | 'card'
  /** what the adapter met, codes only (architecture §2.6); the host records it while the opening is
   *  in use */
  readonly diagnose?: (entry: Omit<DiagnosticEntry, 'id'>) => void
  /** the app comes back to the foreground: due work and open replays run again (§3.4) */
  readonly lifecycle?: { onState(cb: (s: 'active' | 'background') => void): () => void; current?(): 'active' | 'background' }
  /** 'dereg-only': opened by a delete only to deregister (§2.1 rule 9 S3, architecture §4.2): no
   *  transport, no timers, no intent recovery, nothing submitted (review 420 R5-2) */
  readonly mode?: 'normal' | 'dereg-only'
  /** the measuring probe of the harness (perf.ts): counts and times store, holder, sync and publish */
  readonly perf?: PerfProbe
  /** a real exclusive writer lock covers this opening from before its store opens until after it
   *  closed (host.ts): the holder store answers reads from memory (store-idb.ts). Default false */
  readonly exclusive?: boolean
  /** the harness only (harness.html?measure=gestures&holder=rows; the app passes none): opens the holder on a
   *  store of its own (harness/holder-rows.ts) instead of on the one value */
  readonly holderOpener?: HolderOpener
  publish(models: ReadModels): void
  emit(e: AppEvent): void
}

/** 'after-journal': the process dies after the intent is journaled as running, before the act */
export interface RltpFaults {
  /** after-journal: the process dies after an intent is journaled as running, before its act;
   *  before-take: after inbox messages are written to the history, before takeMessages */
  killAt: 'after-journal' | 'before-take' | null
  /** a hold point of the contact order's dedupe read (CONTACT-ORDER.md; the interleaving tests) */
  probe?: ((point: 'dedupe:before' | 'dedupe:after', actId: string) => Promise<void> | void) | null
  /** hold points of the re-meeting tests: an unordered gesture before its journal is read and written
   *  (`journal:before`), and any act after its journal, right before its library effect (`act:before`).
   *  `publish:read`: a publish read its app snapshot and has not projected it yet.
   *  Without a hook no turn passes at these points: the order of everything else stays as it is */
  hold?: ((point: 'journal:before' | 'act:before' | 'publish:before' | 'publish:read', actId: string) => Promise<void> | void) | null
}

export interface Session {
  readonly ns: string
  readonly generation: number
  /** the last published models (null before the first bundle) */
  models(): ReadModels | null
  intent<T>(command: keyof typeof ACTS & string, target: string, dedupe: string, input: Readonly<Record<string, unknown>>, preview?: CardPreview): IntentHandle<T>
  confirmIntent<T>(actId: ActId): IntentHandle<T>
  /** intent recovery (N11): the same act, actId and inputs again, for a replay intent whose outcome is unknown */
  retryIntent<T>(actId: ActId): IntentHandle<T>
  discardIntent(actId: ActId): Promise<Result>
  previewCard(raw: string): Promise<Result<CardPreview>>
  /** the entry a contact id stands for now (entries.ts): itself, or the entry it was joined into */
  entryOf(contactId: string): string
  /** the stock in numbers (stock-report.ts): the library's field report of the stored state, as lines; null
   *  where it cannot be read or reported on */
  stockReport(): Promise<readonly string[] | null>
  /** the inviter's camera read a back-code (shared-connect without a carrier, lib 0.22.0): the proposal of
   *  the own shown code it answers, as if a carrier had brought it; the confirmation opens */
  readBackCode(raw: string): Promise<Result<BackRead>>
  /** EXPERIMENTAL: the login at services over the library's holder.login (login.ts) */
  readonly login: LoginDesk
  /** the services this device holds an identifier for */
  logins(): Promise<Result<readonly LoginServiceView[]>>
  /** read boundary of a conversation: the item `upTo` and everything before it count as read */
  markRead(key: string, upTo: string): void
  /** entries in the library's inbox not yet taken over (tests) */
  inboxSize(): Promise<number>
  /** the sent card of the scanner toward this contact, as QR text, until mutual */
  sentCard(contactId: string): Promise<string | null>
  setProfile(input: { name: string; image?: string }, actId: string): Promise<void>
  /** resolves when nothing is queued (tests, harness) */
  idle(): Promise<void>
  /** the carrier's work in flight for this opening (tests, harness; 0 for a carrier that takes documents) */
  transportBusy(): number
  /** timer and journal work in flight that nobody awaits (tests, harness: rest means 0) */
  timerBusy(): number
  /** holder calls running now, also one longer than idle's bounded drain (a receive under load; tests,
   *  harness: rest means 0) */
  holderBusy(): number
  /** the opening became the one in use: hand over what the holder keeps for transport */
  offer(): void
  /** own documents in the holder's custody, not yet taken by a carrier (the last custody view) */
  readonly queued: ReadStore<number>
  /** how the carrier carries the relationships (a custody carrier; none for one that takes documents) */
  readonly carriage: ReadStore<Carriage>
  /** each open shared-connect enactment's own wire state (shared-connect-carriage.ts `wires`) */
  readonly invitations: ReadStore<Readonly<Record<string, 'connected' | 'connecting' | 'unreachable'>>>
  quiesce(): Promise<void>
  seal(): void
  /** ends the opening: resolves once the holder's running operation finished and the stores are closed */
  close(): Promise<void>
}

const bigger = (a: string, b: string) => BigInt(a) > BigInt(b)

function toAppError(e: unknown): AppError {
  if (e instanceof GateClosedError) return { kind: 'locked' }
  if (e instanceof InfraError) {
    if (e.code === 'unknown-commit-outcome') return { kind: 'infra', code: 'unknown-outcome', retryable: true }
    if (e.code === 'commit-conflict') return { kind: 'infra', code: 'conflict', retryable: true }
    if (e.code === 'key-provider') return { kind: 'infra', code: 'key-provider', retryable: true }
    return { kind: 'infra', code: 'storage', retryable: true }
  }
  if (e instanceof CryptoUnavailableError) return { kind: 'infra', code: 'crypto-unavailable', retryable: false }
  if (e instanceof Error && e.name === 'StoreSealedError') return { kind: 'locked' }
  return { kind: 'infra', code: 'storage', retryable: true }
}

/** The holder's transient answer to a receive, the library's `concludable` (lib 0.8.0): nothing
 *  committed, the carrier keeps the document. Delivery 0.83 names `failed(rate-limited)` the one
 *  failure that is transient (RLTP-DEL-5820, 6280); every other failure of stages 1 to 8, also
 *  `gate-future` and `consumed-challenge`, is terminal and concluded. */
const transient = (r: ReceiveResult): boolean => !concludable(r)

/** A failed opening whose holder did not close: the store stays open, the namespace taken, and
 *  `closeAgain` is tried until it went through (TRANSPORT.md rule 4, LIFECYCLE.md) */
export class UnclosedOpeningError extends Error {
  constructor(
    readonly reason: unknown,
    readonly closeAgain: () => Promise<void>,
  ) {
    super('opening failed and its holder did not close')
    this.name = 'UnclosedOpeningError'
  }
}

/** How long one attempt to close a holder may take (device time) before the opening counts as not
 *  closed (§2.1 rule 9: S2 goes on after 2 s; the same bound for S5, so a hanging host never holds a
 *  lock, a switch or the next unlock). */
export const CLOSE_LIMIT_MS = 2000
/** S2: the running holder calls get this long (device time) before the shutdown goes on */
export { DRAIN_LIMIT_MS } from './transport'

/** A holder close that did not return within CLOSE_LIMIT_MS: the opening stays registered as closing */
export class HolderCloseTimeout extends Error {
  constructor() {
    super('holder close did not return in time')
    this.name = 'HolderCloseTimeout'
  }
}

export async function openSession(deps: SessionDeps): Promise<Session> {
  const sealer = await createSealer(deps.dek, deps.subtle ? { subtle: deps.subtle } : {})
  const seal = { sealed: false }
  const probe = deps.perf ? { perf: deps.perf } : {}
  /** with a probe: the holder call a store read or commit runs in, from the gate once it exists */
  const owner = { of: (): string | null => null }
  // a store instance per opening: it starts with nothing held, also beside an older opening (staged
  // restore, another database) or after one of the same namespace (a new generation)
  const store = holderStoreOf(deps, sealer, seal, owner)
  const app: AppDb = idbAppDb({ idb: deps.idb, name: appDbName(deps.ns), sealer, seal, ...probe })
  // from the first store on, a failed opening leaves nothing open (review 420 R1-3, R2 R1-3): every
  // later step registers its own undo, run in reverse when the opening fails
  const undo: (() => void | Promise<void>)[] = [
    () => {
      seal.sealed = true
      store.close()
      app.close()
    },
  ]
  const r = { store, app, seal, owner, unclosed: null as null | (() => Promise<void>) }
  try {
    return await build(deps, r, undo)
  } catch (e) {
    const steps = undo.reverse()
    // the stores close only after the holder did
    const stores = steps.pop()
    for (const u of steps) {
      try {
        await u()
      } catch {
        // keep undoing
      }
    }
    const closeAgain = r.unclosed
    if (!closeAgain) {
      stores?.()
      throw e
    }
    throw new UnclosedOpeningError(e, async () => {
      await closeAgain()
      await stores?.()
    })
  }
}

interface HolderPorts {
  readonly keys: ReturnType<typeof keysFromRootIkm>
  readonly retry?: Partial<RetryPolicy>
}
/** What a session hands over to a `HolderOpener`. */
export interface HolderOpening {
  readonly idb: IDBFactory
  readonly ns: string
  /** the database of the one value of `ns` (store-idb.ts) */
  readonly oneValueName: string
  readonly sealer: Sealer
  readonly uuid: () => string
  readonly clock: ClockPort
  readonly perf?: PerfProbe
  /** the holder call a store call runs in */
  readonly owner: () => string
}
/** Opens the holder of a session on another store than the one value, in databases of its own. The host counts
 *  these among the databases of the namespace (HolderHost.databaseNames, namespaceOf): a delete removes them. */
export interface HolderOpener {
  /** the holder, and the close of its store */
  open(at: HolderOpening, ports: HolderPorts, opts: HolderOptions): Promise<{ readonly holder: Holder; readonly store: { close(): void } }>
  /** every database it writes for `ns`, beside the session's own two; its names hold `ns` */
  databaseNames(ns: string): readonly string[]
  /** the namespace of one of its database names, or null for any other name */
  namespaceOf(databaseName: string): string | null
}

/** The holder's store of an opening and the holder on it: the one place that chooses between the one value
 *  (store-idb.ts) and the store of a `holderOpener` handed in. The store closes after the holder did
 *  (openSession's undo). */
interface HolderStoreOf {
  open(ports: HolderPorts, opts: HolderOptions): Promise<Holder>
  /** the stored state for the stock report; null where the store does not hand out the whole state */
  state(): Promise<unknown>
  close(): void
}
function holderStoreOf(deps: SessionDeps, sealer: Sealer, seal: { sealed: boolean }, owner: { of: () => string | null }): HolderStoreOf {
  const probe = deps.perf ? { perf: deps.perf } : {}
  const { holderOpener } = deps
  if (!holderOpener) {
    const store = idbHolderStore({ idb: deps.idb, name: holderDbName(deps.ns), sealer, uuid: () => deps.entropy.uuid(), seal, exclusive: deps.exclusive === true, ...probe, ...(deps.perf ? { owner: () => owner.of() } : {}) })
    return { open: (ports, opts) => createHolder({ store, ...ports }, opts), state: async () => (await store.read()).state, close: () => store.close() }
  }
  let opened: { close(): void } | null = null
  let closed = false
  return {
    async open(ports, opts) {
      const r = await holderOpener.open({ idb: deps.idb, ns: deps.ns, oneValueName: holderDbName(deps.ns), sealer, uuid: () => deps.entropy.uuid(), clock: deps.clock, ...probe, owner: () => `in ${owner.of() ?? 'no holder call'}` }, ports, opts)
      opened = r.store
      if (closed) r.store.close()
      return r.holder
    },
    state: async () => null,
    close() {
      closed = true
      opened?.close()
    },
  }
}

async function build(deps: SessionDeps, r: { store: HolderStoreOf; app: AppDb; seal: { sealed: boolean }; owner: { of: () => string | null }; unclosed: null | (() => Promise<void>) }, undo: (() => void | Promise<void>)[]): Promise<Session> {
  const { ns, clock, entropy } = deps
  const { store, app, seal } = r
  // effectiveNow (§3.4 N11): never behind a time this device already used, across restarts; the high
  // mark is kept in app-db and raised with every journal write and every sync
  // a failed read aborts the opening: never a smaller substitute for an unknown high mark (R2 R1-9)
  let highWhen = (await app.get<{ high: number }>('kv', KV.clock))?.high ?? 0
  const now = () => clock.now()
  const when = () => (highWhen = Math.max(highWhen, now()))
  // the login at services reads the same clock as every act (`when`): one time base, as the library asks
  const holder: Holder = await store.open({ keys: keysFromRootIkm(deps.rootIkm), ...(deps.retry ? { retry: deps.retry } : {}) }, { login: { transport: loginTransport(), now: when, appLink: LOGIN_APP_LINK } })
  const perf = deps.perf
  const gate: Gate<Holder> = createGate(holder, deps.generation, perf)
  if (perf) r.owner.of = () => gate.inHolder()
  /** a hand-over's start on the probe's timeline: whether the document went to the carrier (kinds only) */
  const outMarked = (entry: { readonly kind: string; readonly type: string; readonly resend?: unknown }, start: () => boolean): (() => boolean) =>
    perf?.mark
      ? () => {
          const ok = start()
          mark(perf, 'transport.out', `${entry.kind} ${entry.type.split('/').pop() ?? ''}${entry.resend !== undefined ? ' (a duplicate\'s answer)' : ''} ${ok ? 'handed to the carrier' : 'not handed'}`)
          return ok
        }
      : start
  let holderClosed: Promise<void> | null = null
  /** the holder's own close, kept across attempts: a close that outlived the limit is awaited again,
   *  never started twice; a rejected one is forgotten, so the next attempt calls close() again */
  let holderClose: Promise<void> | null = null
  /** holder.close() once, each attempt bounded by CLOSE_LIMIT_MS of device time (§2.1 rule 9 S2, S5): a
   *  host that hangs leaves the opening `closing` (registered, retried by the next close or open of the
   *  namespace, which then fails instead of waiting for ever); the lock never waits on it */
  const closeHolder = (): Promise<void> => {
    holderClosed ??= (async () => {
      holderClose ??= holder.close().catch((e: unknown) => {
        holderClose = null
        throw e
      })
      let cancel: () => void = () => undefined
      const limit = new Promise<'late'>((r) => {
        cancel = clock.setTimer(clock.now() + CLOSE_LIMIT_MS, () => r('late'))
      })
      try {
        if ((await Promise.race([holderClose.then(() => 'closed' as const), limit])) === 'late') throw new HolderCloseTimeout()
      } finally {
        cancel()
      }
    })().catch((e: unknown) => {
      // a failure of the host is tried again by the next call; a timeout stands for the rest of this
      // shutdown (quiesce and close share one 2 s window), `retryClose` opens the next window
      if (!(e instanceof HolderCloseTimeout)) holderClosed = null
      throw e
    })
    return holderClosed
  }
  /** a new attempt after a failed or timed-out one (the register's retry, the next open) */
  const retryClose = (): Promise<void> => {
    holderClosed = null
    return closeHolder()
  }
  undo.push(async () => {
    gate.close()
    try {
      await closeHolder()
    } catch (e) {
      r.unclosed = retryClose
      throw e
    }
  })

  const deregOnly = deps.mode === 'dereg-only'
  // The personal community (Identity §2, §5.4): founded at the first opening that lacks it, so a holder
  // created before lib 0.11.0 gets its community anchor too. One act under one actId per namespace:
  // a crash between commit and this check replays it; a second founding is refused (already-founded).
  // Not on a sealed store (a delete past its seal) and not in a dereg-only opening: nothing is written
  // there any more. After the undo list holds the holder's close, so a failure here closes it.
  if (!seal.sealed && !deregOnly && (await holder.profile()).community === undefined) {
    const r = await holder.foundPersonalCommunity({ name: 'personal' }, { when: clock.now(), actId: `community:${ns}` })
    if (!r.ok && r.code !== 'already-founded') deps.diagnose?.({ at: clock.now(), code: 'community-not-founded', detail: r.code })
  }
  let stopped = deregOnly
  /** Every clock timer of this opening is a resource of the opening (LIFECYCLE.md, resource register;
   *  CONTACT-ORDER.md "Timers", #428): it is held here with its cancel, the end of the opening and a
   *  failed opening cancel all and drop the references, and a timer of an ended opening that fires
   *  anyway does nothing. Nothing of the opening stays reachable from the clock after its end. */
  const timers = new Set<() => void>()
  /** work a timer or an event started and nobody awaits (the due time, the journal's expiry and
   *  replay): counted, so a caller waiting for rest sees it while it runs, also when a holder call in
   *  it takes longer than idle's bounded drain (review 468 #6, like the carrier's busy() in #461) */
  let background = 0
  const track = <T>(p: Promise<T>): Promise<T> => {
    background++
    void p.then(
      () => void background--,
      () => void background--,
    )
    return p
  }
  const setTimer = (at: number, cb: () => void): (() => void) => {
    let done = false
    const own = () => {
      if (done) return
      done = true
      timers.delete(own)
      cancel()
    }
    const cancel = clock.setTimer(at, () => {
      if (done) return
      done = true
      timers.delete(own)
      if (!stopped) cb()
    })
    if (!done) timers.add(own)
    return own
  }
  const cancelTimers = () => {
    for (const c of [...timers]) c()
  }
  undo.push(() => cancelTimers())
  let models: ReadModels | null = null
  /** the contacts of the read models published last: what the screens show, and so what a gesture saw. The
   *  holder's views are taken over before they are published (`lastViews`), and a gesture taken in between
   *  still saw the ones before */
  let shownContacts: readonly ContactView[] | null = null
  let appSeq = 0
  /** the one reading of a contact id (entries.ts), from the last bundle's contacts */
  let entries: Entries = entryIds([])
  let lastViews: { commitSeq: string; contacts: readonly ContactView[]; prompts: readonly PromptView[]; profile: ProfileView; connections: readonly SharedConnectView[]; relayed: Record<string, boolean | null>; groups: readonly GroupView[]; pendingJoins: readonly PendingJoinView[]; provenance: Record<string, Readonly<Record<string, readonly string[]>>> } | null = null
  /** whether a messaging identity names a relay, by DID: the library's full resolution, a known answer kept */
  const relayedOf = relayCache()
  /** events announced but not yet taken over, and the ids already taken (dedupe of act results) */
  let pending: HolderEvent[] = []
  const seen = new Set<string>()
  /** the same time for a check that only reads (a preview, a deadline, a limit): never behind a time this
   *  device already used, and it raises the high mark not (only what is written moves it, `when`) */
  const timeNow = () => Math.max(highWhen, now())
  const clockWrite = (): AppWrite => ({ store: 'kv', key: KV.clock, value: { high: when() } })
  // the library's act journal holds an act for its retention, max(P90D, retry horizon), after the
  // commit (lib 0.6.1 replay): an open record is settled through holder.replay until one day before
  // that, never by running its act blind (review 421 R10-1)
  const horizonMs = deps.retry?.horizonMs ?? RETRY_HORIZON_MS
  const manualLimitMs = Math.max(90 * 86_400_000, horizonMs) - 86_400_000
  /** when an open record expires: one day before the library may forget its actId */
  const expiresAt = (r: IntentRecord) => r.createdAt + manualLimitMs

  // ── serial queue: every app-db write of lib-derived data and every publish goes through it ────
  let chain: Promise<unknown> = Promise.resolve()
  const queue = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn)
    chain = p.catch(() => undefined)
    return p
  }

  /** the input of the read models published last, with its commitSeq: what `showJournaled` builds on */
  let published: { input: ProjectionInput; commitSeq: number } | null = null
  /** Intent records a gesture of this opening journaled, until a snapshot a publish read holds them. A
   *  record is new under its actId when it is journaled, so a snapshot without it was copied before its
   *  write landed (an intent record leaves the store only at its retention, long after a publish read it):
   *  every publish adds the ones its snapshot lacks, and none of them shows less than the publish before */
  const journaledEarly = new Map<string, IntentRecord>()
  const publishModels = (input: ProjectionInput, commitSeq: number) => {
    perf?.count('project')
    const endProject = startSpan(perf, 'project')
    let next: ReadModels
    try {
      next = project(input)
    } finally {
      endProject?.()
    }
    if (stopped) return
    models = next
    shownContacts = input.contacts
    published = { input, commitSeq }
    perf?.count('publish')
    const endPublish = startSpan(perf, 'publish')
    try {
      deps.publish(next)
    } finally {
      endPublish?.()
    }
  }
  /** A gesture's record is journaled: the models published last, with this record, are published at once,
   *  before its act and outside the serial queue, without a holder read or `quiet()`. The projection shows
   *  what it shows of an open record from the record alone (an own message as `committing`, a decision
   *  answered); everything else is the last published bundle, so app data never shows beside views of
   *  another state. Synchronous from the snapshot to the publish, like the tail of `publishFromDb`: the two
   *  never interleave, and the one that publishes later has the greater revision (commitSeq never smaller,
   *  app seq greater) and every early record (`journaledEarly`). */
  const showJournaled = (rec: IntentRecord) => {
    if (stopped) return
    journaledEarly.set(rec.actId, rec)
    const base = published
    if (!base || base.input.intents.some((r) => r.actId === rec.actId)) return
    appSeq++
    perf?.count('publish.journaled')
    try {
      publishModels({ ...base.input, revision: revision(deps.generation, base.commitSeq, appSeq), now: timeNow(), intents: [...base.input.intents, rec] }, base.commitSeq)
    } catch {
      // nothing published: the next sync shows the record
    }
  }

  const publishFromDb = async (): Promise<void> => {
    if (stopped || !lastViews) return
    const used = lastViews.contacts
    // a hold point of the tests: the holder's views are taken over, the read models not yet published
    if (deps.faults?.hold) await deps.faults.hold('publish:before', '')
    const snap = await app.readAll()
    // a hold point of the tests: the snapshot is copied, a gesture journaled now is not in it
    if (deps.faults?.hold) await deps.faults.hold('publish:read', '')
    const lines = [...snap.log.values()] as LogLine[]
    const intents = [...snap.intents.values()] as IntentRecord[]
    // from here to the publish nothing waits (showJournaled runs between two publishes, never inside one)
    for (const [actId, r] of journaledEarly) {
      if (snap.intents.has(actId)) journaledEarly.delete(actId)
      else intents.push(r)
    }
    const encounters = (snap.kv.get(KV.encounters) as EncounterCache | undefined) ?? EMPTY_ENCOUNTERS
    const reads = (snap.kv.get(KV.reads) as ReadMarks | undefined) ?? {}
    const ledger = (snap.kv.get(KV.ledger) as Ledger | undefined) ?? EMPTY_LEDGER
    appSeq++
    const commitSeq = Number(lastViews.commitSeq)
    publishModels(
      {
        revision: revision(deps.generation, commitSeq, appSeq),
        // the session's time: a code or a request past its end is not offered again after the clock went back
        now: timeNow(),
        timeZone: clock.timeZone(),
        anchorShort: deps.anchorShort,
        contacts: used,
        prompts: lastViews.prompts,
        profile: lastViews.profile,
        connections: lastViews.connections,
        relayed: lastViews.relayed,
        groups: lastViews.groups,
        pendingJoins: lastViews.pendingJoins,
        provenance: lastViews.provenance,
        encounters,
        displayed: (snap.kv.get(KV.displayed) as DisplayedCards | undefined) ?? {},
        lines,
        intents,
        reads,
        shown: ledger.contacts,
      },
      commitSeq,
    )
  }

  /** Ingest and publish one consistent bundle (§3.1 steps 1 to 6). */
  const syncOnce = async (): Promise<void> => {
    perf?.count('sync')
    const endSync = startSpan(perf, 'sync')
    /** the open span of the view reads; ended when every view is computed, or by a throw on the way */
    let endViews: (() => void) | undefined
    try {
      if (stopped) return
      perf?.count('sync.attempt')
      // own messages whose sender status can still change, and those held until the relationship is ready
      // (read before the views: only this queue writes them)
      const own = ([...(await app.readAll()).log.values()] as LogLine[]).filter((l): l is MessageLine => l.kind === 'message' && l.dir === 'out')
      const pendingOut = own.filter((l) => l.digest !== null && !statusFinal(l.status))
      const waiting = own.filter((l) => l.held === 'not-ready')
      perf?.count('sync.pendingOut', pendingOut.length)
      endViews = startSpan(perf, 'sync.views', () => `${pendingOut.length} open messages`)
      // Every view from one read of the store (`holder.views()`), all at the commit `a`: views and the events
      // taken over (`pending` up to `a`) are one state, so no second read checks for a commit in between. A
      // later commit is not lost: the subscriber keeps its events in `pending` and asks for a sync, which
      // runs after this one (`nextSync` is cleared before this run reads). The serial take-over keeps the
      // published bundles from running backwards; it does not keep a bundle current with the holder, which
      // may have committed meanwhile. What the bundle starts works on that state: sendHeld starts acts the
      // library decides again, carry hands its contacts to the carrier, which plans from them (instances,
      // chained relationships and their ack states); the follow-up sync brings the newer state.
      // The whole computation, provenance included, runs in one gate call: the end of the opening waits for
      // it, and the snapshot is dropped with it (only the derived views are kept, `lastViews`).
      const { a, contacts, prompts, inbox, statusViews, profile, connections, relayed, groups, pendingJoins, provenance } = await gate.run(async (h) => {
        perf?.count('sync.holderReads')
        const v = await h.views()
        const connections = v.sharedConnect()
        const groups = v.groups()
        // whether each ceremony's link names a relay, from the stored link (also after a restart)
        const relayed = Object.fromEntries(await Promise.all(connections.map(async (c) => [c.id, await relayedOf(c.role === 'responder' ? c.link.from : c.did)] as const)))
        // who invited whom, per group this device holds the log of (Membership RLTP-MT-3400)
        const provenance: Record<string, Readonly<Record<string, readonly string[]>>> = {}
        for (const g of groups) {
          const p = await v.groupProvenance(g.id)
          if (p) provenance[g.id] = p
        }
        return {
          a: v.commitSeq,
          // one reading of "verified" for ingest, projection and the flows (connectedContact)
          contacts: v.contacts().map(connectedContact),
          prompts: v.prompts(),
          inbox: v.inbox(),
          statusViews: pendingOut.map((l) => v.deliveryStatus(l.digest ?? '')),
          profile: v.profile(),
          connections,
          relayed,
          groups,
          pendingJoins: v.pendingJoins(),
          provenance,
        }
      }, 'sync views')
      endViews?.()
      endViews = undefined
      const take = pending.filter((e) => !bigger(e.commitSeq, a))
      mark(perf, 'sync.take', () => `${take.length} events taken over`)
      const encounters = (await app.get<EncounterCache>('kv', KV.encounters)) ?? EMPTY_ENCOUNTERS
      const ledger = (await app.get<Ledger>('kv', KV.ledger)) ?? EMPTY_LEDGER
      const statuses = pendingOut.map((line, i) => ({ line, items: statusViews[i]?.items ?? [] }))
      const out = ingest({ commitSeq: a, now: now(), events: take, contacts, prompts, encounters, ledger, inbox, statuses, waiting })
      const writes: AppWrite[] = [
        { store: 'kv', key: KV.encounters, value: out.encounters },
        { store: 'kv', key: KV.ledger, value: out.ledger },
        { store: 'kv', key: KV.applied, value: { commitSeq: a } },
        clockWrite(),
        ...out.lines.map((l) => ({ store: 'log' as const, key: l.id, value: l })),
      ]
      // the opening ended while the views were computed or read: nothing of it is taken over any more
      if (stopped) return
      // the history is durable first; only then the library may drop the inbox entries (N4)
      await app.write(writes)
      // events count as taken over only once their derivation is durable (review 420 R1-1)
      pending = pending.filter((e) => !take.includes(e))
      if (stopped) return
      lastViews = { commitSeq: a, contacts, prompts, profile, connections, relayed, groups, pendingJoins, provenance }
      entries = entryIds(contacts)
      // which relationships a custody carrier carries, and which instance closes at a chaining
      if (deps.transport.kind === 'custody' && !deregOnly) deps.transport.carry(contacts)
      await publishFromDb()
      if (out.take.length > 0) {
        if (deps.faults?.killAt === 'before-take') {
          deps.faults.killAt = null
          stopped = true
          return
        }
        await gate.run((h) => h.takeMessages([...out.take], { when: when() }), 'sync takeMessages')
      }
      sendHeld(contacts)
    } finally {
      endViews?.()
      endSync?.()
    }
  }
  /** a sync whose failure is the caller's (opening) */
  const syncStrict = () => queue(syncOnce)
  /** until no holder call runs, bounded in macrotask turns like idle (never wall time, #429): a held
   *  call (tests) delays a build, never blocks it; an ended opening stops waiting at once, so no turn
   *  of the event loop keeps it reachable (#428) */
  const quiet = () =>
    stopped
      ? Promise.resolve()
      : gate.drain(30, async (turns) => {
          for (let i = 0; i < turns && !stopped; i++) await new Promise((r) => setTimeout(r, 0))
        })
  /** quiet() on the probe's timeline: how many holder calls the sync waits for, and until when */
  const quietMarked = async (): Promise<void> => {
    if (!perf?.mark) return quiet()
    mark(perf, 'sync.quiet.start', `${gate.running()} holder calls running`)
    try {
      await quiet()
    } finally {
      mark(perf, 'sync.quiet.end', `${gate.running()} holder calls running`)
    }
  }
  /** the sync queued and not started yet: every caller until it starts joins it, so a burst of commits
   *  is built into the model once, plus one follow-up for what came while that build ran */
  let nextSync: Promise<void> | null = null
  /** with a probe: the open `sync.wait` spans of the callers waiting for the next sync to start, and why
   *  each asked */
  const waiting: (() => void)[] = []
  const waitingWhy: string[] = []
  /** Every publication goes through the collector (snapshot, take-over, app read): app data never
   *  shows beside views of another state (review 420 R2-1). A failed sync keeps the last consistent
   *  bundle and tries again after a second. */
  /** `why`: who asked, for the probe's timeline only (an act's result, a commit, a timer, a transport event) */
  const sync = (why = 'other'): Promise<void> => {
    if (perf) {
      waiting.push(perf.span('sync.wait'))
      waitingWhy.push(why)
      mark(perf, 'sync.ask', () => `${why}, ${nextSync ? 'joins the sync asked for' : 'asks a new sync'}`)
    }
    if (nextSync) return nextSync
    const p = queue(async () => {
      mark(perf, 'sync.queued.end')
      // the build starts when the holder calls of the burst returned: its snapshot holds the burst
      // instead of a commit in the middle of it; commits until then still join this run
      await quietMarked()
      // from here on the reads run: a later commit needs a run of its own (the follow-up)
      nextSync = null
      if (perf) {
        mark(perf, 'sync.wait.end', () => `${waiting.length} waiting callers: ${waitingWhy.join('; ')}`)
        for (const end of waiting.splice(0)) end()
        waitingWhy.splice(0)
      }
      await syncOnce()
    }).catch((e: unknown) => {
      retrySoon()
      throw e
    })
    nextSync = p
    return p
  }
  let retryTimer: (() => void) | null = null
  const retrySoon = () => {
    if (stopped || retryTimer) return
    retryTimer = setTimer(now() + 1000, () => {
      retryTimer = null
      void sync('retry timer').catch(() => undefined)
    })
  }

  // ── timers, transport ───────────────────────────────────────────────────────────────────────
  /** The timer of the next round: one at most. Only `endTimer` lets go of it, and it cancels it. Every round
   *  begins with that, whatever brought it (`due`): it names anew all that is still to come. */
  let timer: { at: number; cancel: () => void } | null = null
  const endTimer = () => {
    timer?.cancel()
    timer = null
  }
  const schedule = (at: number | undefined) => {
    if (at === undefined || stopped) return
    if (timer && timer.at <= at) return
    endTimer()
    try {
      timer = { at, cancel: setTimer(at, () => void track(due())) }
    } catch {
      // no timer: the next round or return to the foreground names the time again
    }
  }

  // ── transport: the holder's custody (Delivery 0.83 RLTP-DEL-6120 to 6135, lib 0.6.0) ──────────
  // The holder keeps every outbound document, regular or acknowledgement, until a service took it or
  // the holder gave it up, across a lock and the end of a process. This opening keeps no store of its
  // own: it hands over what holder.pendingTransport names (only after a completed resume of this
  // opening), each through holder.handOver, the check and the start of the send in one step of the
  // holder's queue. What it handed over lives only in this opening's transport lease; the lease
  // withdraws it when the opening stops, and the next opening hands it over again from the holder.
  /** handed over by this opening and still named by the holder, by deposit identity (`depositKey`):
   *  the digest for a regular hand-over, `digest#n` for a duplicate's answer. It decides the end of each
   *  identity at the lease (withdraw or end) and is never cleared by a report (review 426 R1-1) */
  const handed = new Set<string>()
  /** own documents in custody at the last view */
  const queued = writableStore(0)
  /** the identities not to hand over again in this pass: handed over and not answered `later` */
  const filed = new Set<string>()
  /** reported awaiting-transport: the carrier keeps no copy; handed over again when the network comes
   *  back, at the holder's next due time or at activation, never in the same pass (no report loop) */
  const parked = new Set<string>()
  /** set at a due time: what was handed over and not answered goes over again (a lost or late report
   *  is `later`, TRANSPORT.md rule 1; the carrier takes a digest once) */
  let resend = false
  const offerOnce = async (): Promise<void> => {
    if (waits('carrier', VIEW)) return
    const again = resend
    resend = false
    let view: Awaited<ReturnType<Holder['pendingTransport']>>
    try {
      view = await gate.run((h) => h.pendingTransport(when()), 'transport pendingTransport')
    } catch {
      failedNow('carrier', VIEW)
      return
    }
    recovered('carrier', VIEW)
    if (!view.ok || stopped) return
    // the holder's time never runs back, and the app's neither (review 421 R9-1)
    highWhen = Math.max(highWhen, view.at)
    queued.set(view.entries.filter((e) => e.kind === 'document' && e.resend === undefined).length)
    // a custody carrier hands each document over through the holder itself (lib reconcile)
    if (deps.transport.kind === 'custody') return deps.transport.reconcile(view)
    const transport = deps.transport
    const named = new Set(view.entries.map(depositKey))
    const digests = new Set(view.entries.map((e) => e.digest))
    // every identity is decided on its own, regular hand-over and each duplicate's answer apart, up to
    // the lease (TRANSPORT.md rule 6, #426): a regular hand-over the holder no longer names is not to be
    // sent (RLTP-DEL-6135), its copy leaves the device unless the carrier took it already; a
    // duplicate's answer whose hand-over began left the view by it (Delivery 6330), that is its end, an
    // event of its own (R22-1), never a revocation, also when the regular retries of its digest end
    const gone: string[] = []
    const ended: string[] = []
    for (const k of handed) {
      if (named.has(k)) continue
      handed.delete(k)
      filed.delete(k)
      if (k.includes('#')) ended.push(k)
      else gone.push(k)
    }
    for (const d of parked) if (!digests.has(d)) parked.delete(d)
    if (ended.length > 0) transport.end(ended)
    if (gone.length > 0) transport.withdraw(gone)
    for (const call of ['carrier', 'report'] as const) forget(call, (k) => k !== VIEW && !named.has(k))
    for (const entry of view.entries) {
      const k = depositKey(entry)
      if ((filed.has(k) && !again) || parked.has(entry.digest) || stopped) continue
      // refused, or handed over and its report not recorded: again after the pause, and handed over it would
      // only be reported again
      if (waits('carrier', k) || waits('report', k)) continue
      // runs inside the holder's queue, right after its check: no lock, no other step in between
      const start = () => {
        if (stopped || !transport.ready()) return false
        // a duplicate's answer ends with its begun hand-over: it starts only when the carrier can take it
        if (entry.resend !== undefined && transport.status.get().network !== 'online') return false
        // the deadline at the start itself, not at the call: time passes while the holder reads (6135)
        if (timeNow() >= entry.notAfter) return false
        // filed before the deposit: a report the transport gives synchronously finds it (review 420 R12-4)
        filed.add(k)
        if (transport.submit([entry])) {
          handed.add(k)
          recovered('carrier', k)
          return true
        }
        filed.delete(k)
        // `later`: the timer offers again, no user action needed
        failedNow('carrier', k)
        return false
      }
      // a check the holder could not make, or not write down, is the document's failure too
      await gate.run((h) => h.handOver(entry, when(), outMarked(entry, start)), 'transport handOver').catch(() => failedNow('carrier', k))
    }
  }
  // one pass at a time; a request meanwhile runs one more pass after it
  let offering: Promise<void> | null = null
  let offerAgain = false
  const offer = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (offering) {
      offerAgain = true
      return offering
    }
    offering = (async () => {
      do {
        offerAgain = false
        await offerOnce().catch(() => undefined)
      } while (offerAgain && !stopped)
    })().finally(() => {
      offering = null
    })
    return offering
  }
  /** The members of the own groups are still to be asked for what their logs hold beyond this device's
   *  (Access stage 1: the log travels between members, nobody keeps it for the group). Due once per
   *  opening and again at every return to the foreground; it stays due until a request went through,
   *  so a failure is tried again by the timer and a resume that failed first does not skip it (#534).
   *  A deregistration-only opening asks nobody. */
  let groupsDue = !deregOnly
  const GROUPS_RETRY_MS = [1000, 5000, 30_000, 120_000] as const
  let groupsFailures = 0
  /** Runs after a completed resume. The requests leave from the holder's custody like every document;
   *  one that reaches nobody is given up by the holder. A device in no group asks nobody. */
  const catchUpGroups = async (): Promise<void> => {
    if (stopped || !groupsDue) return
    try {
      const r = await gate.run((h) => h.syncGroups({ when: when() }), 'groups syncGroups')
      groupsDue = false
      groupsFailures = 0
      if (r.ok && r.outbound.length > 0) await offer()
    } catch {
      // the gate closed or the storage failed: still due, the timer comes back with a growing pause
      schedule(now() + GROUPS_RETRY_MS[Math.min(groupsFailures, GROUPS_RETRY_MS.length - 1)]!)
      groupsFailures++
    }
  }
  /** a resume of this opening completed: the holder's time is reconciled, open records may be settled
   *  (review 421 R10-1) */
  let resumed = false
  /** THE RULE OF THE ROUNDS. A round (`due`) tries everything that is due. What fails waits for a pause of its
   *  own, and the round at the pause's end tries it again. This holds for every item of every source:
   *
   *    (a) an item that failed is not tried again inside its pause, whatever path comes by it;
   *    (b) an item outside its pause is tried in the next round, whatever else failed: no item extends or
   *        shortens the pause of another, and none ends a pass before the others had their turn;
   *    (c) there is at most one round timer (`endTimer`), and it is set while anything is paused: every item
   *        skipped or failed names its end (`waits`, `failedNow`), since a round begins by ending the timer.
   *        So once the causes are gone, all that is due is done within one longest pause, without a person;
   *    (d) no pause is longer than `DUE_RETRY_MAX_MS`.
   *
   *  The sources, their items, and where each is held to its pause; nothing else reaches them:
   *    tick, resume  one item each. `inRound`: called by a round only, and once at a time: a second round meanwhile
   *                  joins the call. What follows a resume waits for one that completed
   *    journal       each open record (its expiry, its replay, its lookup), the reading (`PASS`) and the deletion of
   *                  finished records (`PURGE`, one write). Passes may run beside each other: so each asks right
   *                  before it reads, settles a record or deletes. What a person confirms or retries runs at once
   *    carrier       each document (`offerOnce`), and the holder's list of them (`VIEW`)
   *    report        each document whose report the holder could not record: it is neither handed over nor reported
   *  Apart from these: `catchUpGroups` and the contact order (`planOrdered`) keep pauses of their own.
   *
   *  The first pause is short: most failures pass at once (a store busy, a transaction aborted). It doubles with
   *  every further failure in a row: a store that is full stays full. The cap is what a person waits at most,
   *  without coming back to the app, once the cause is gone. The first success, a return to the foreground and a
   *  new opening begin anew. */
  const DUE_RETRY_MS = 1000
  const DUE_RETRY_MAX_MS = 60_000
  type Retried = 'tick' | 'resume' | 'journal' | 'carrier' | 'report'
  interface Pause {
    readonly failures: number
    readonly until: number
  }
  /** What failed and did not work since. Bounded by what there is to do: an item leaves when it works, and a
   *  document the holder no longer names, a record no longer open with the next offer or pass (`forget`). */
  const pauses: Readonly<Record<Retried, Map<string, Pause>>> = { tick: new Map(), resume: new Map(), journal: new Map(), carrier: new Map(), report: new Map() }
  /** a pause is never longer than the cap: a longer one means the device's clock was set back, and it is over */
  const pausing = (p: Pause | undefined): boolean => {
    const left = (p?.until ?? 0) - now()
    return left > 0 && left <= DUE_RETRY_MAX_MS
  }
  /** names the round at the end of the item's pause, also of one that ended meanwhile */
  const nameEnd = (call: Retried, what: string): void => schedule(pauses[call].get(what)?.until)
  /** whether the item is in its pause; the round at its end is named then */
  const waits = (call: Retried, what: string): boolean => {
    if (!pausing(pauses[call].get(what))) return false
    nameEnd(call, what)
    return true
  }
  /** the pause begins with the failure itself; `failedNow` also names the round at its end */
  const pause = (call: Retried, what: string): void => {
    const before = pauses[call].get(what)
    // a failure while the pause runs (a person's retry, a pass begun before) does not make it longer
    if (pausing(before)) return
    const failures = before?.failures ?? 0
    pauses[call].set(what, { failures: failures + 1, until: now() + Math.min(DUE_RETRY_MAX_MS, DUE_RETRY_MS * 2 ** failures) })
  }
  const failedNow = (call: Retried, what: string): void => {
    pause(call, what)
    nameEnd(call, what)
  }
  const recovered = (call: Retried, what: string): void => void pauses[call].delete(what)
  /** what is gone (a document given up, a record settled) no longer counts as failed */
  const forget = (call: Retried, gone: (what: string) => boolean): void => {
    for (const what of [...pauses[call].keys()]) if (gone(what)) recovered(call, what)
  }
  const VIEW = 'view'
  const PASS = 'pass'
  const PURGE = 'purge'
  /** One pass over the app's own open records. Only its reading can end it: a record that could not be settled
   *  and a deletion that failed say so themselves, and the pass goes on. */
  const journalPass = async (fn: () => Promise<void>): Promise<void> => {
    if (stopped || deregOnly || waits('journal', PASS)) return
    try {
      await fn()
      recovered('journal', PASS)
    } catch {
      failedNow('journal', PASS)
    }
  }
  const readJournal = async () => {
    if (waits('journal', PASS)) throw new Error('the journal could not be read a moment ago')
    return app.readAll()
  }
  /** A round's call of the holder: whether it succeeded. Its pause begins when it fails; the caller names the
   *  round at its end. `fn` answers the due time the call named. */
  const calling = new Map<Retried, Promise<boolean>>()
  const inRound = (call: 'tick' | 'resume', fn: () => Promise<number | undefined>): Promise<boolean> => {
    const running = calling.get(call)
    if (running) return running
    if (waits(call, call)) return Promise.resolve(false)
    const p = fn()
      .then(
        (at) => {
          recovered(call, call)
          schedule(at)
          return true
        },
        // gate closed or storage failure
        () => {
          pause(call, call)
          return false
        },
      )
      .finally(() => calling.delete(call))
    calling.set(call, p)
    return p
  }
  /** A due time: the holder's tick, then its resume, each by the rule above. Neither waits for the other to
   *  succeed: a tick that fails (a store that takes no more, say) does not stop the sending, which only the
   *  resume decides. */
  const due = async () => {
    endTimer()
    const ticked = await inRound('tick', async () => {
      const t = await gate.run((h) => h.tick(when()), 'timer tick')
      return t.ok ? t.nextDueAt : undefined
    })
    const resumedNow = await inRound('resume', async () => {
      const r = await gate.run((h) => h.resume(when()), 'timer resume')
      resumed = true
      return r.nextDueAt
    })
    // the end of a pause is named once both have ended: no round begins beside a slow resume
    if (!ticked) nameEnd('tick', 'tick')
    if (!resumedNow) {
      nameEnd('resume', 'resume')
      // nothing is handed over until a resume of this opening completes (the holder refuses
      // pendingTransport meanwhile). The journal's own retention holds anyway (R12-4)
      await journalPass(() => expireOpen(true))
      return
    }
    parked.clear()
    resend = true
    await offer()
    if (deregOnly) return
    await catchUpGroups()
    // a failed expiry or replay is tried again, without activation or network (R10-3)
    await journalPass(replayOpen)
  }

  undo.push(() => {
    stopped = true
  })
  // ── shared-connect (shared-connect-carriage.ts): a wire per enactment at the build's carrier ──
  // The holder runs the ceremony; the carriage moves its documents. Only with a carrier that has such
  // wires (the VTI mediator) and never in a dereg-only opening.
  const keys = keysFromRootIkm(deps.rootIkm)
  const lease = deps.transport
  const sharedConnect: SharedConnectCarriage | null =
    lease.kind === 'custody' && !deregOnly
      ? createSharedConnectCarriage({
          open: (cfg) => lease.sharedConnect(cfg),
          keys,
          views: () => gate.run((h) => h.sharedConnect(), 'ceremony sharedConnect view'),
          receive: async (doc, sender) => {
            mark(perf, 'transport.in', 'ceremony document')
            const r = await gate.run((h) => h.sharedConnectReceive(doc, sender, when()), 'ceremony sharedConnectReceive')
            if (r.ok) schedule(r.nextDueAt)
            return r
          },
          attempts: {
            read: async () => (await app.get<Record<string, number>>('kv', KV.connectAttempts)) ?? {},
            write: (next: Readonly<Record<string, number>>) => queue(() => app.write([{ store: 'kv', key: KV.connectAttempts, value: next }])),
          },
          now,
          setTimer,
          diagnose: (code, detail) => deps.diagnose?.({ at: now(), code, ...(detail !== undefined ? { detail } : {}) }),
        })
      : null
  undo.push(() => sharedConnect?.stop())
  const unsubscribe = holder.subscribe(({ events }) => {
    if (stopped) return
    // the commit's events, kinds only, and the holder call it ran in (announced inside the library's step)
    if (perf?.mark) mark(perf, 'holder.events', `${eventKinds(events)} in ${gate.inHolder() ?? 'no holder call'}`)
    // every commit's events, also those of a document the carriage itself handed to the holder
    sharedConnect?.events(events)
    for (const e of events) {
      if (seen.has(e.eventId)) continue
      seen.add(e.eventId)
      pending.push(e)
      const app = toAppEvent(e)
      if (app) deps.emit(app)
    }
    void sync('a holder commit (subscriber)').catch(() => undefined)
    // every commit may change what the holder keeps for transport (an act, a resume, a report, a
    // receipt and its acknowledgement or a duplicate's answer): the view decides, never a result's copy
    if (!deregOnly) void offer()
  })

  undo.push(() => unsubscribe())
  undo.push(() => deps.transport.stop())
  /** the holder's receive of an envelope a carrier delivered, and its answer to the carrier: a failure
   *  (storage, a closed gate) throws and is `later` in the lease (TRANSPORT.md) */
  const receive = async (env: unknown, via?: Via) => {
    mark(perf, 'transport.in', 'envelope')
    const r = await gate.run((h) => h.receive(env, when(), via ? { via } : {}), 'transport receive')
    mark(perf, 'transport.in.taken', () => `${r.disposition}${r.disposition === 'unique' ? `: ${eventKinds(r.events)}` : ''}`)
    // validated answers for own documents (an acknowledgement, a refusal): a custody carrier's open
    // deposits are answered before the collection that carried them is concluded (lib 0.7.0)
    if (r.disposition === 'unique' && deps.transport.kind === 'custody') {
      const answered = r.events.filter((e) => e.type === 'delivery.status' && (e.status === 'delivered' || e.status === 'failed')).map((e) => (e as { digest: string }).digest)
      if (answered.length > 0) deps.transport.answered(answered)
    }
    if (r.disposition === 'failed' && r.key === 'unknown') return { r, answer: 'not-mine' as const }
    // transient: nothing committed, the carrier keeps the document and the holder judges it afresh
    // when it comes again (RLTP-DEL-5820, 6280; RLTP-VTI-1265: only a concludable refusal is
    // acknowledged)
    if (transient(r)) return { r, answer: 'later' as const }
    if (r.disposition === 'unique') schedule(r.nextDueAt)
    return { r, answer: 'taken' as const }
  }
  /** an envelope at a displayed card's instance (TRANSPORT.md "The displayed card's instance",
   *  RLTP-VTI-1255): the holder judges it; when it takes it (`unique` or `duplicate-known`), the record
   *  of the card's challenge is the relationship holding the card's N */
  const receiveAtCard = async (env: unknown, card: DisplayedCard) => {
    const { r, answer } = await receive(env)
    if (r.disposition !== 'unique' && r.disposition !== 'duplicate-known') return { answer, recorded: null }
    const contacts = await gate.run((h) => h.contacts(), 'transport contacts (card)')
    const recorded = contacts.flatMap((c) => c.relationships.flatMap((x) => x.bindings)).find((b) => b.carrierNonce.nonce === card.nonce) ?? null
    return { answer, recorded }
  }
  /** what a custody carrier needs of this opening (TRANSPORT.md "The VTI mediator") */
  const carrierOpening: CarrierOpening = {
    rootIkm: deps.rootIkm,
    // one object for the opening: the library binds an adapter instance to the gate of its first reconcile
    gate: {
      handOver: (entry, at, start) => gate.run((h) => h.handOver(entry, at, outMarked(entry, start)), 'transport handOver'),
      get closed() {
        return stopped || !gate.isOpen()
      },
    },
    acks: {
      get: (relId) => app.get('kv', `${KV.acks}${relId}`),
      put: (relId, state) => app.write([{ store: 'kv', key: `${KV.acks}${relId}`, value: state }]),
    },
    when,
    offer: () => void offer(),
    answered: async (digests) => {
      const out: string[] = []
      for (const d of digests) {
        const v = await gate.run((h) => h.deliveryStatus(d), 'transport deliveryStatus')
        if (v.items.some((x) => x.digest === d && (x.status === 'delivered' || (x.status === 'failed' && x.reason === 'rejected-by-receiver') || (x.status === 'accepted' && x.held === true)))) out.push(d)
      }
      return out
    },
    record: async (r) => {
      // a storage failure or a closed gate throws: the carrier keeps the answer unacknowledged. `ok: false`
      // is only `unknown-digest`, a document the holder has no entry for: nothing to record, so the
      // answer is concluded and acknowledged like one that binds nothing (RLTP-VTI-5080)
      mark(perf, 'transport.report', () => `carrier answer ${r.status}`)
      const x = await gate.run((h) => h.report(r, when()), `transport report ${r.status}`)
      if (x.ok) schedule(x.nextDueAt)
    },
    receiveAtCard,
    diagnose: (code, detail) => deps.diagnose?.({ at: now(), code, ...(detail !== undefined ? { detail } : {}) }),
  }
  if (!deregOnly) deps.transport.start({
    // the holder's own answer only
    envelope: async (env, via) => (await receive(env, via)).answer,
    report: (r: DeliveryReport) => {
      // the carrier keeps no copy of what waits: the holder does, and it goes over again later. Only the
      // re-offer lock is lifted: other deposits of the digest stay handed, their end is decided as before
      if (r.status === 'awaiting-transport') {
        parked.add(r.digest)
        for (const k of [...filed]) if (k.split('#')[0] === r.digest) filed.delete(k)
      }
      mark(perf, 'transport.report', () => `lease report ${r.status}`)
      const k = depositKey(r)
      // not recorded a moment ago: the document goes over again after the pause and is reported anew
      if (waits('report', k)) return
      void gate
        .run((h) => h.report(r, when()), `transport report ${r.status}`)
        .then((x) => {
          recovered('report', k)
          if (x.ok) schedule(x.nextDueAt)
        })
        // a report the holder could not record is `later`: the next due time hands the document over again
        .catch(() => failedNow('report', k))
    },
  }, carrierOpening)

  // ── command service (§3.4) ──────────────────────────────────────────────────────────────────
  const inflight = new Map<string, IntentHandle<unknown>>()
  /** the inputs of the gesture a key runs for (intent only) */
  const inflightInput = new Map<string, Readonly<Record<string, unknown>>>()
  /** where the key of a command holds its contact id (`acts.ts` `keyContact`): the command is the key's
   *  first part */
  const keyContactOf = (dedupe: string): number | undefined => ACTS[dedupe.slice(0, Math.max(0, dedupe.indexOf('|'))) as keyof typeof ACTS]?.keyContact
  /** a gesture's key as the entries stand now (entries.ts): the key of a record or a running gesture taken
   *  under an id that became an alias since is read so, never rewritten */
  const keyNow = (dedupe: string, input: Readonly<Record<string, unknown>> | null | undefined) => entryDedupe(entries, dedupe, input?.contactId, keyContactOf(dedupe))
  /** the running gesture of a key, also one taken under an id of the person that became an alias since */
  const runningUnder = (dedupe: string): string | undefined => (inflight.has(dedupe) ? dedupe : [...inflight.keys()].find((k) => keyNow(k, inflightInput.get(k)) === dedupe))

  const putIntent = (r: IntentRecord) => app.write([{ store: 'intents', key: r.actId, value: r }, clockWrite()])

  // ── contact order (CONTACT-ORDER.md, issue #425) ───────────────────────────────────────────
  // Block and unblock of one contact: each gesture (dedupe, journal with the older open record
  // superseded, the library parts, `done`) and each recovery of such a record runs in the contact's
  // serial section, entered synchronously when the gesture is taken. The last gesture taken sets the
  // target state; a record left open is completed in the same order, also after the deadline.
  const sections = new Map<string, Promise<unknown>>()
  /** no contact's mark: a lifting act that carries it is refused by the library whatever the contact is made of */
  const NO_MARK = ''
  /** The person a contact stands for in `contacts`: the targets of its entry and of every alias, and the
   *  entry's `joined` mark (the library's: what the contact is made of). A contact they do not hold stands
   *  for itself and has no mark a lifting act could run on. */
  interface Person {
    readonly targets: readonly string[]
    readonly joined: string
  }
  /** What a gesture stands for. A join may widen what it waits for, never what it reaches: `targets` are
   *  every id the session knows of the person by now (the order of running), `replaces` the ids of the
   *  contact as the screen showed it (whose older records the gesture may replace or reuse), `joined` that
   *  contact's mark (what its act may lift). */
  interface Seen extends Person {
    readonly replaces: readonly string[]
  }
  // `replaces` is compared with the contact an older record's gesture was for (`tappedOf`), not with the
  // id the record is kept under
  const personIn = (contacts: readonly ContactView[] | null | undefined, target: string): Person => {
    const id = target.startsWith('c:') ? target.slice(2) : null
    const c = id === null ? undefined : contacts?.find((x) => x.id === id || x.aliases.includes(id))
    return c ? { targets: [c.id, ...c.aliases].map((x) => `c:${x}`), joined: c.joined } : { targets: [target], joined: NO_MARK }
  }
  /** the person as the holder's views stand: whose records a recovery completes */
  const personOf = (target: string): Person => personIn(lastViews?.contacts, target)
  /** The serial section over the given ids of a person: behind whatever runs under any of them (a gesture
   *  taken for the fresh contact of a second meeting before the app read the join runs under that id), and
   *  ahead of whatever enters under any of them later. Whoever enters reads and runs the records under
   *  these ids and no others: a record under an id outside them may be running in a section of its own. */
  const section = <T>(ids: readonly string[], fn: () => Promise<T>): Promise<T> => {
    const p = Promise.all(ids.map((id) => sections.get(id))).then(fn)
    const tail = p.catch(() => undefined)
    for (const id of ids) sections.set(id, tail)
    void tail.then(() => {
      for (const id of ids) if (sections.get(id) === tail) sections.delete(id)
    })
    return p
  }
  /** the last gesture taken per contact while it runs: the same gesture again joins it */
  const lastTaken = new Map<string, { readonly dedupe: string; readonly input: Readonly<Record<string, unknown>>; readonly joined: string | undefined; readonly handle: IntentHandle<unknown> }>()
  /** contacts whose recovery waits for their section: one at a time per contact */
  const recovering = new Set<string>()
  /** contacts whose next recovery is planned on the clock, with the timer's cancel */
  const planned = new Map<string, () => void>()
  const ORDER_RETRY = [2000, 10_000, 60_000]
  const LOCKED: Result<never> = { ok: false, error: { kind: 'locked' } }
  const UNKNOWN: Result<never> = { ok: false, error: { kind: 'infra', code: 'unknown-outcome', retryable: true } }
  const ordered = (r: IntentRecord) => ACTS[r.command as keyof typeof ACTS]?.ordered === true
  /** the lanes of an ordered record (acts.ts `lanes`): the parts of the contact's state it sets */
  const lanesOf = (r: IntentRecord): readonly string[] => ACTS[r.command as keyof typeof ACTS]?.lanes?.(r.input ?? {}) ?? [r.command]
  /** a gesture covers an older record when it sets every part the older one sets: only then the
   *  older one's target state is replaced whole, and only then it is superseded (CONTACT-ORDER.md
   *  "Queue", review 483 round 3) */
  const covers = (lanes: readonly string[], older: IntentRecord) => lanesOf(older).every((l) => lanes.includes(l))
  /** a record's place in its contact's queue; a record written before 3.0.4 has no seq and comes first */
  const place = (r: IntentRecord) => r.seq ?? 0
  /** the contact a record's gesture was for, as a target: the id the human tapped, which the input keeps
   *  as given (the record's own target is read as the entry the session knew then) */
  const tappedOf = (r: IntentRecord): string => (typeof r.input?.contactId === 'string' ? `c:${r.input.contactId}` : r.target)
  /** the open ordered records under the given targets (the ids of one person), in queue order. Records
   *  under two ids were taken before the app read their join and may share a place: among them the order
   *  changes nothing (CONTACT-ORDER.md "A contact joined meanwhile"), so it is only fixed */
  const openOrdered = (all: Iterable<unknown>, targets: readonly string[]): IntentRecord[] =>
    ([...all] as IntentRecord[])
      .filter((r) => targets.includes(r.target) && ordered(r) && isOpen(r))
      .sort((a, b) => place(a) - place(b) || a.createdAt - b.createdAt || (a.actId < b.actId ? -1 : a.actId > b.actId ? 1 : 0))
  /** the open records whose order cannot be told: the same place under one id (two without a seq, or a seq written twice) */
  const undecidable = (open: readonly IntentRecord[]): IntentRecord[] => open.filter((r) => open.some((o) => o !== r && o.target === r.target && place(o) === place(r)))
  /** A journal with open ordered records of one contact whose order cannot be told was not written
   *  under the contract. The records are dropped as invalid and a diagnostic entry without content
   *  records it (CONTACT-ORDER.md "Invalid journal"). */
  const INVALID_JOURNAL = 'contact-order-invalid-journal'
  const dropInvalid = async (records: readonly IntentRecord[]): Promise<void> => {
    await app.write([...records.map((r): AppWrite => ({ store: 'intents', key: r.actId, value: null })), clockWrite()])
    deps.diagnose?.({ at: now(), code: INVALID_JOURNAL, ref: 'CONTACT-ORDER.md' })
  }
  /** at opening, before any recovery: every contact's open ordered records of undecidable order */
  const dropInvalidJournal = async (): Promise<void> => {
    const byTarget = new Map<string, IntentRecord[]>()
    for (const v of (await app.readAll()).intents.values()) {
      const r = v as IntentRecord
      if (!ordered(r) || !isOpen(r)) continue
      byTarget.set(r.target, [...(byTarget.get(r.target) ?? []), r])
    }
    const invalid = [...byTarget.values()].flatMap(undecidable)
    if (invalid.length > 0) await dropInvalid(invalid)
  }
  /** the end of an older gesture's record, written with the newer one's journal */
  const supersededWrite = (r: IntentRecord): AppWrite => ({
    store: 'intents',
    key: r.actId,
    value: { ...r, state: 'done', input: null, outcome: { ok: false, error: { kind: 'refused', code: 'superseded' } }, finishedAt: now() } satisfies IntentRecord,
  })

  /** an open record is never left without a planned completion: after every attempt that did not
   *  finish it, the next one is on the clock (the last wait repeats) */
  /** failed attempts per contact in this opening since its last finished record: the backoff grows
   *  also where the failure could not be written (review 422 R7-1) */
  const tries = new Map<string, number>()
  const planOrdered = (target: string) => {
    if (stopped || planned.has(target)) return
    const n = (tries.get(target) ?? 0) + 1
    tries.set(target, n)
    const wait = ORDER_RETRY[Math.min(n, ORDER_RETRY.length) - 1]!
    const cancel = setTimer(now() + wait, () => {
      planned.delete(target)
      if (!stopped) void recoverOrdered(target)
    })
    planned.set(target, cancel)
  }
  const markOpen = async (rec: IntentRecord): Promise<void> => {
    const again: IntentRecord = { ...rec, state: 'outcome-unknown', attempts: rec.attempts + 1 }
    await putIntent(again).catch(() => undefined)
    void sync('intent kept open').catch(() => undefined)
    planOrdered(rec.target)
  }
  /** one attempt's answer: the result for the handle, and whether the record is finished (`done`)
   *  or still open, when the queue behind it waits */
  interface Attempt<T> {
    readonly result: Result<T>
    readonly settled: boolean
  }
  const stillOpen = <T>(result: Result<T>): Attempt<T> => ({ result, settled: false })
  /** One attempt at an ordered record, inside its contact's section: the parts (each answered from the
   *  library's act journal, or run), then `done` with the outcome in one write. A storage failure and a
   *  transient refusal keep the record open with its recovery planned; a final refusal finishes it. */
  const runOrdered = async <T>(rec: IntentRecord, spec: ActSpec): Promise<Attempt<T>> => {
    if (stopped || !gate.isOpen()) return stillOpen(LOCKED)
    if (deps.faults?.killAt === 'after-journal') {
      // the process dies here: the record stays journaled, the next opening completes it
      deps.faults.killAt = null
      return stillOpen(UNKNOWN)
    }
    const input = rec.input ?? {}
    if (deps.faults?.hold) await deps.faults.hold('act:before', rec.actId)
    let r: ActOutcome
    try {
      // a record journaled before the mark existed carries none: a lifting act of it runs on no contact
      r = await inSpan(perf, 'act', () => gate.run((h) => spec.run(h, input, { when: rec.when, actId: rec.actId, ifJoined: rec.joined ?? NO_MARK }, actContext), `act ${rec.command}`), rec.command)
    } catch (e) {
      const error = toAppError(e)
      // locked: the opening ended, the next one completes the record (replayOpen)
      if (error.kind === 'locked') return stillOpen(LOCKED)
      await markOpen(rec)
      return stillOpen(UNKNOWN)
    }
    if (r.ok && r.nextDueAt !== undefined) schedule(r.nextDueAt)
    // "not now", or a later part refused after a committed one (the state is partial): the record
    // stays open, its completion planned (CONTACT-ORDER.md "Failures")
    // (#485: the handle says open, like every other open path, not refused)
    if (!r.ok && ('partial' in r || TRANSIENT_REFUSALS.has(r.code))) {
      await markOpen(rec)
      return stillOpen(UNKNOWN)
    }
    const value = r.ok ? spec.outcome(r.events, input) : undefined
    const outcome = r.ok ? { ok: true as const, value } : { ok: false as const, error: mapActError(r.code) }
    if (r.ok) {
      for (const e of r.events) {
        if (seen.has(e.eventId)) continue
        seen.add(e.eventId)
        pending.push(e)
      }
    }
    try {
      await putIntent({ ...rec, state: 'done', input: null, attempts: rec.attempts + 1, outcome, finishedAt: now() })
      // a finished record resets the contact's backoff (review 422 R8-2), and its planned recovery where
      // nothing under the id is left open. A gesture does not run every open record under its id (one of
      // another contact, as the screen showed it, is left to its own recovery): that recovery stays planned
      tries.delete(rec.target)
      const left = await app
        .readAll()
        .then((snap) => openOrdered(snap.intents.values(), [rec.target]).some((r) => r.actId !== rec.actId))
        .catch(() => true)
      if (!left) {
        planned.get(rec.target)?.()
        planned.delete(rec.target)
      }
    } catch (e) {
      // the library's state stands; the next attempt finds the act in its journal and finishes
      if (toAppError(e).kind === 'locked') return stillOpen(LOCKED)
      planOrdered(rec.target)
      return stillOpen(UNKNOWN)
    }
    const endSync = startSpan(perf, 'finish.sync')
    try {
      await sync('act finished (ordered)').catch(() => undefined)
    } finally {
      endSync?.()
    }
    return { result: outcome.ok ? { ok: true, value: value as T } : outcome, settled: true }
  }
  /** a queue's run, oldest first: each record gets its attempt; one that stays open holds the rest,
   *  their recovery is planned with it. `last` is the attempt the run ended with, `of` every record's */
  interface QueueRun {
    readonly last: Attempt<unknown> | null
    readonly of: ReadonlyMap<ActId, Attempt<unknown>>
  }
  const runQueue = async (recs: readonly IntentRecord[]): Promise<QueueRun> => {
    let last: Attempt<unknown> | null = null
    const of = new Map<ActId, Attempt<unknown>>()
    for (const rec of recs) {
      const spec = ACTS[rec.command as keyof typeof ACTS]
      if (!spec) continue
      last = await runOrdered(rec, spec)
      of.set(rec.actId, last)
      if (!last.settled) break
    }
    return { last, of }
  }
  /** A gesture of the contact order, in its section: journal (every older open record it covers
   *  superseded in the same write), taken; then the queue ahead of it, oldest first, then its own
   *  attempt. A record ahead that stays open keeps this one waiting: taken, open, recovery planned. */
  const orderedGesture = async <T>(spec: ActSpec, command: string, target: string, seen: Seen, dedupe: string, input: Readonly<Record<string, unknown>>, actId: ActId, taken: () => void): Promise<Result<T>> => {
    if (stopped || !gate.isOpen()) return LOCKED
    let rec: IntentRecord
    let ahead: IntentRecord[]
    try {
      await deps.faults?.probe?.('dedupe:before', actId)
      const journal = async (): Promise<{ rec: IntentRecord; ahead: IntentRecord[] }> => {
        const snap = await app.readAll()
        // every open record of the person, for the place in the queue; and of those the ones the gesture saw:
        // the records whose own gesture was for a contact the screen showed as this one (`tappedOf`: a record
        // is kept under the id the session read its contact as, which may be the joined person already while
        // the screen showed two). A record of another contact, as shown, was not seen: it is not replaced by
        // this gesture, not reused, and not run by it; its own recovery runs it
        const known = openOrdered(snap.intents.values(), seen.targets)
        const open = known.filter((r) => seen.replaces.includes(tappedOf(r)))
        await deps.faults?.probe?.('dedupe:after', actId)
        const lanes = spec.lanes?.(input) ?? [command]
        // the same gesture at the end of the queue (a failure, a restart): that record and its actId;
        // its act answers from the library's journal, never a second act (§3.4 step 1). The same gesture
        // on the person as it stands after a join is another: the older one saw less
        const last = open.at(-1)
        const same = last && last.dedupe !== undefined && keyNow(last.dedupe, last.input) === dedupe && sameInput(last.input, input) && last.joined === seen.joined ? last : null
        const rec: IntentRecord = same ?? {
          actId, command: command as IntentRecord['command'], target, policy: spec.policyFor?.(input) ?? spec.policy, state: 'journaled', dedupe,
          input: structuredClone(input), when: when(), createdAt: now(), seq: Math.max(0, ...known.map(place)) + 1, attempts: 0, joined: seen.joined,
        }
        // replaced whole: every older record this gesture covers; the rest stays ahead in the queue
        const superseded = open.filter((r) => r !== same && covers(lanes, r))
        // a block taken ends the wait of every message held for the person as the app knows it now (its
        // ids `seen.targets`), in the journal's own write: taken and held as blocked are one step, also
        // when the library refuses the block later or an unblock replaces it before it ran
        const held = command === 'block' ? heldByBlock(snap.log.values(), (id) => seen.targets.includes(`c:${id}`)) : []
        // journal before the first effect (§3.4 step 2): this gesture, the end of every record it covers
        // and the messages a block holds, one write
        if (!same || superseded.length > 0 || held.length > 0) {
          await app.write([
            ...superseded.map(supersededWrite),
            ...(same ? [] : [{ store: 'intents' as const, key: rec.actId, value: rec }]),
            ...held.map((l) => ({ store: 'log' as const, key: l.id, value: l })),
            clockWrite(),
          ])
        }
        return { rec, ahead: open.filter((r) => r !== same && !superseded.includes(r)) }
      }
      // a block's journal reads and writes the history in the serial queue, where every other writer of a
      // message line writes (the take-over, an act's result, a held send's start): no write in between
      ;({ rec, ahead } = command === 'block' ? await queue(journal) : await journal())
      taken()
    } catch (e) {
      return { ok: false, error: toAppError(e) }
    }
    void sync('intent journaled (ordered)').catch(() => undefined)
    const { last: held } = await runQueue(ahead)
    // a record ahead stays open: this gesture is taken and waits behind it, with the planned recovery
    if (held && !held.settled) return !held.result.ok && held.result.error.kind === 'locked' ? LOCKED : UNKNOWN
    return (await runOrdered<T>(rec, spec)).result
  }
  const orderedIntent = <T>(spec: ActSpec, command: string, target: string, dedupe: string, input: Readonly<Record<string, unknown>>): IntentHandle<T> => {
    // the person as the gesture saw it: the contact the human tapped, in the read models published last
    // (never the holder's views taken over since), with its ids and its mark. The act carries the mark,
    // and the library refuses a lifting act once the contact is made of something else
    const tapped = personIn(shownContacts, typeof input.contactId === 'string' ? `c:${input.contactId}` : target)
    const seen: Seen = { targets: [...new Set([target, ...tapped.targets, ...personOf(target).targets])], replaces: tapped.targets, joined: tapped.joined }
    const last = lastTaken.get(target)
    if (last?.dedupe === dedupe && last.joined === seen.joined) {
      // the same gesture again with nothing between: it joins; other inputs under the key are refused (R9-3)
      if (!sameInput(last.input, input)) return { actId: last.handle.actId, done: Promise.resolve({ ok: false, error: { kind: 'refused', code: 'superseded' } }), journaled: Promise.resolve(false) }
      return last.handle as IntentHandle<T>
    }
    const actId = entropy.uuid() as ActId
    if (stopped || !gate.isOpen()) return { actId, done: Promise.resolve(LOCKED), journaled: Promise.resolve(false) }
    let taken: (v: boolean) => void = () => undefined
    const journaled = new Promise<boolean>((r) => (taken = r))
    // entered now, synchronously: the order of the sections is the order of the gestures
    const done = section(seen.targets, () => orderedGesture<T>(spec, command, target, seen, dedupe, input, actId, () => taken(true)))
      .catch((e: unknown): Result<T> => ({ ok: false, error: toAppError(e) }))
      .finally(() => {
        taken(false)
        if (lastTaken.get(target)?.handle === handle) lastTaken.delete(target)
      })
    const handle: IntentHandle<T> = { actId, done, journaled }
    lastTaken.set(target, { dedupe, input: structuredClone(input), joined: seen.joined, handle: handle as IntentHandle<unknown> })
    return handle
  }
  /** Recovery of a contact's queue, in its section (timer, activation, reopening, retryIntent): every
   *  open record gets its attempt, oldest first; one that stays open holds the rest (no deadline).
   *  Asked for one record (`retryIntent`, #484), the answer is that record's: its attempt's result,
   *  `unknown-outcome` while it waits behind one that stayed open, `superseded` once it is no longer
   *  open (a newer gesture replaced it meanwhile). */
  const recoverOrdered = async (given: string, asked?: ActId): Promise<Result<unknown>> => {
    // the queue is the person's: without the contacts of this opening the ids of a person are not known,
    // and two of its queues would run beside each other
    if (lastViews === null) await sync('recovery needs contacts').catch(() => undefined)
    if (stopped || !gate.isOpen()) return LOCKED
    if (lastViews === null) {
      planOrdered(given)
      return UNKNOWN
    }
    const target = entryKey(entries, given)
    if (recovering.has(target)) return { ok: false, error: { kind: 'unavailable', reason: 'in-flight' } }
    recovering.add(target)
    // the ids of the person now, fixed here: the section covers them, and the records read inside it are
    // the ones under them. A record under an id that joins the person later runs in its own section
    const ids = [...new Set([target, ...personOf(target).targets])]
    return section(ids, async (): Promise<Result<unknown>> => {
      recovering.delete(target)
      if (stopped || !gate.isOpen()) return LOCKED
      let recs: IntentRecord[]
      try {
        const open = openOrdered((await app.readAll()).intents.values(), ids)
        const invalid = undecidable(open)
        // never under the contract; dropped like at opening, nothing of them runs
        if (invalid.length > 0) await dropInvalid(invalid)
        recs = open.filter((r) => !invalid.includes(r))
      } catch (e) {
        if (toAppError(e).kind === 'locked') return LOCKED
        planOrdered(target)
        return UNKNOWN
      }
      const run = await runQueue(recs)
      if (asked) {
        const own = run.of.get(asked)
        if (own) return own.result
        return recs.some((r) => r.actId === asked) ? UNKNOWN : { ok: false, error: { kind: 'refused', code: 'superseded' } }
      }
      return run.last?.result ?? { ok: false, error: { kind: 'refused', code: 'superseded' } }
    }).catch((e: unknown): Result<unknown> => ({ ok: false, error: toAppError(e) }))
  }

  /** An intent whose outcome is unknown (§3.4 step 4): an encounter act waits for the human again
   *  (N3), a lost showCard is dropped, a replay act is repeated by the rounds, after its pauses, within the horizon. */
  const unknownOutcome = async (rec: IntentRecord): Promise<void> => {
    const state = rec.policy === 'confirm-again' ? 'needs-confirmation' : rec.policy === 'discard' ? 'expired' : 'outcome-unknown'
    await putIntent({ ...rec, state, ...(state === 'expired' ? { input: null } : {}) }).catch(() => undefined)
    void sync('intent outcome unknown').catch(() => undefined)
    if (state === 'expired') return
    // it may have committed: a round asks the library's journal, also for one that waits for the human
    lookedUp.delete(rec.actId)
    failedNow('journal', rec.actId)
  }

  /** the act of this attempt did not start: the record keeps what it knew before (a record that may
   *  have committed stays so, never back to 'journaled', review 421 R11-2) */
  const notStarted = async (rec: IntentRecord): Promise<void> => {
    await putIntent({ ...rec, attempts: rec.attempts + 1 }).catch(() => undefined)
    void sync('intent not started').catch(() => undefined)
    if (rec.policy === 'replay') failedNow('journal', rec.actId)
    planJournal()
  }

  /** open with an unknown outcome; a record left 'journaled' or 'running' by a failed write counts too
   *  (nothing in flight holds it: callers check inflight first, review 421 R3-5, R5-3) */
  const replayable = (r: IntentRecord) => !executing.has(r.actId) && !knownAnswer.has(r.actId) && (r.state === 'outcome-unknown' || r.state === 'journaled' || r.state === 'running')
  /** An open record settled by the command service on its own: under the gesture's key, with its
   *  inputs and as taken, like the gesture itself (a changed text under the key is refused, R10-2) */
  const settle = (rec: IntentRecord, spec: ActSpec) => {
    if (!resumed) return
    const key = rec.dedupe !== undefined ? keyNow(rec.dedupe, rec.input) : `retry|${rec.actId}`
    if (runningUnder(key) !== undefined) return
    const h: IntentHandle<unknown> = {
      actId: rec.actId,
      journaled: Promise.resolve(true),
      done: execute(rec, spec).finally(() => {
        if (inflight.get(key) !== h) return
        inflight.delete(key)
        inflightInput.delete(key)
      }),
    }
    inflight.set(key, h)
    if (rec.input) inflightInput.set(key, structuredClone(rec.input))
  }

  /** What the finished act leaves behind beside its outcome (§3.4 step 4, N4), all in the
   *  transaction that marks the intent done: the encounter cache from its own events, the resolution
   *  of a decision it decided. */
  const finishWrites = async (rec: IntentRecord, value: unknown, events: readonly HolderEvent[]): Promise<AppWrite[]> => {
    const input = rec.input ?? {}
    const card = input.card as { anchor?: unknown } | undefined
    const captured = rec.command === 'confirmCard' && input.role === 'sent' && typeof card?.anchor === 'string' ? { anchor: card.anchor } : undefined
    const cache = (await app.get<EncounterCache>('kv', KV.encounters)) ?? EMPTY_ENCOUNTERS
    const { own, sent, met, capturedBy } = applyEncounterEvents(cache, events, rec.when, captured)
    const writes: AppWrite[] = [{ store: 'kv', key: KV.encounters, value: { ...cache, own, sent, met, capturedBy } satisfies EncounterCache }]
    // a card shown with a carrier offer: its N moves from the act input (dropped with `done`) to the
    // displayed cards, in this transaction (TRANSPORT.md "The displayed card's instance")
    const offer = input.carrier as { c?: unknown; nonce?: unknown } | undefined
    const shown = events.find((e) => e.type === 'encounter.shown')
    if (rec.command === 'showCard' && shown?.type === 'encounter.shown' && typeof offer?.c === 'string' && typeof offer.nonce === 'string') {
      const card = shown.card as { keyAgreement?: unknown; challenge?: { issuedAt?: unknown } }
      const issuedAt = typeof card.challenge?.issuedAt === 'string' ? Date.parse(card.challenge.issuedAt) : rec.when
      const t = when()
      const kept = Object.entries((await app.get<DisplayedCards>('kv', KV.displayed)) ?? {}).filter(([, v]) => challengeOpen(v, t))
      const entry = { c: offer.c, nonce: offer.nonce, rkid: String(card.keyAgreement), issuedAt }
      writes.push({ store: 'kv', key: KV.displayed, value: Object.fromEntries([...kept, [shown.challenge, entry]]) satisfies DisplayedCards })
    }
    const decided = (value as { decided?: { prompt: string; choice: 'accept' | 'decline' } } | null)?.decided
    if (decided) {
      const id = `dec:${decided.prompt}`
      const line = await app.get<LogLine>('log', id)
      const resolution: DecisionResolution = { choice: decided.choice, by: 'this-device', at: when(), basis: 'own-act' }
      const contactId = typeof input.contactId === 'string' ? input.contactId : null
      if (line?.kind === 'decision') writes.push({ store: 'log', key: id, value: { ...line, resolution } })
      else if (contactId) writes.push({ store: 'log', key: id, value: { kind: 'decision', id, key: `c:${contactId}`, at: rec.when, decision: decided.prompt, resolution } satisfies LogLine })
    }
    return writes
  }

  /** The cards on display with an offer for this opening's custody carrier, while the holder resolves
   *  their challenge `open`, to the lease: each gets an instance of its own (TRANSPORT.md "The
   *  displayed card's instance"); at the opening also those still open from before a restart. A card
   *  whose challenge resolves `unknown` leaves `displayed` here, at the timer of its end (an opening
   *  timer, LIFECYCLE.md) or at the next opening. */
  let displayedTimer: (() => void) | null = null
  const announceDisplayed = async (): Promise<void> => {
    const lease = deps.transport
    if (lease.kind !== 'custody' || deregOnly || stopped) return
    const t = when()
    const all = (await app.get<DisplayedCards>('kv', KV.displayed)) ?? {}
    if (stopped) return
    const open = Object.entries(all).filter(([, v]) => challengeOpen(v, t))
    // the ended cards leave `displayed` in the serial queue (read afresh there, so a card written meanwhile
    // stays), where the write lands as before; this call does not wait for it: the announcement and a shown
    // code's result do not wait behind a sync queued before. The announcement and the next card's done
    // filter the entries by challengeOpen themselves
    if (open.length !== Object.keys(all).length) {
      void queue(async () => {
        const cur = (await app.get<DisplayedCards>('kv', KV.displayed)) ?? {}
        await app.write([{ store: 'kv', key: KV.displayed, value: Object.fromEntries(Object.entries(cur).filter(([, v]) => challengeOpen(v, when()))) satisfies DisplayedCards }])
      }).catch(() => undefined)
    }
    lease.display(open.filter(([, v]) => v.c === lease.carrier).map(([challenge, v]) => ({ challenge, nonce: v.nonce, rkid: v.rkid, issuedAt: v.issuedAt })))
    displayedTimer?.()
    displayedTimer = null
    if (open.length === 0) return
    const end = Math.min(...open.map(([, v]) => challengeEnd(v)))
    displayedTimer = setTimer(now() + Math.max(0, end - t), () => {
      displayedTimer = null
      void announceDisplayed().catch(() => undefined)
    })
  }

  /** A repeated optical capture reports no contact (N9); the cache of own captures maps the card back. */
  const enrich = async (rec: IntentRecord, value: unknown, skipped?: string): Promise<unknown> => {
    const o = value as EncounterOutcome | null
    // a back-code lives as long as the link it answers (the core shows none past it); an act that ran nothing
    // says why with the reason the act itself found, never one read again now
    if (rec.command === 'showBackCode') {
      if (skipped !== undefined) return { kind: 'not-shown', why: skipped }
      const v = (await gate.run((h) => h.sharedConnect(), 'act result sharedConnect view')).find((x) => x.id === rec.input?.connection)
      if (typeof (value as { qr?: unknown } | null)?.qr === 'string') return { kind: 'shown', qr: (value as { qr: string }).qr, validUntil: (v?.link.exp ?? 0) * 1000 }
      // committed without a code (an act the journal settles): the ceremony's state tells the flow the rest
      return { kind: 'not-shown', why: 'closed' }
    }
    if (rec.command !== 'confirmCard' || o?.kind !== 'already-captured' || o.contactId !== null) return value
    const anchor = (rec.input?.card as { anchor?: unknown } | undefined)?.anchor
    const cache = (await app.get<EncounterCache>('kv', KV.encounters)) ?? EMPTY_ENCOUNTERS
    const contactId = typeof anchor === 'string' ? cache.capturedBy?.[anchor] : undefined
    return contactId ? { kind: 'already-captured', contactId } : value
  }

  /** Runs the act of a journaled record (state running); finishes the record by its outcome. */
  /** the records an execution runs for right now, whatever key started it: a replay never runs beside
   *  them (a record left 'running' by a failed write is replayable, review 421 R5-3) */
  const executions = new Map<string, Promise<Result<unknown>>>()
  /** records whose answer is known (a refusal) and not yet written: recovery leaves them alone */
  const knownAnswer = new Set<string>()
  const executing = { has: (actId: string) => executions.has(actId) }
  /** One execution per actId, whatever path asks (a gesture, retryIntent, confirmIntent, recovery):
   *  a second caller joins it (review 421 R11-3). An open record from before runs only after a
   *  completed resume of this opening (R10-1, R11-2); a fresh gesture runs at once. */
  const execute = <T>(rec: IntentRecord, spec: ActSpec, fresh = false): Promise<Result<T>> => {
    const running = executions.get(rec.actId)
    if (running) return running as Promise<Result<T>>
    // a known answer not yet written belongs to its writer alone (R12-2, R13-4)
    if (knownAnswer.has(rec.actId)) return Promise.resolve({ ok: false, error: { kind: 'unavailable', reason: 'in-flight' } })
    if (!fresh && !resumed) return Promise.resolve({ ok: false, error: { kind: 'unavailable', reason: 'later' } })
    // only a fresh gesture of the composer has no line yet (a new draft key): every other send may find its
    // draft held as blocked when it starts (a held draft released, a record taken before and run again)
    const p = executeOnce<T>(rec, spec, !fresh || rec.auto === true).finally(() => {
      executions.delete(rec.actId)
      // every record's own deadline (expiry, retention) is planned, also without other holder work (R11-4)
      planJournal()
    })
    executions.set(rec.actId, p as Promise<Result<unknown>>)
    return p
  }
  const planJournal = () => {
    if (!stopped && !deregOnly) void track(journalPass(() => expireOpen()))
  }
  /** a write whose content is known, tried again shortly until it holds (no user action needed) */
  const persistLater = (write: () => Promise<void>) => {
    if (stopped) return
    setTimer(now() + 1000, () => {
      if (!stopped) void write().catch(() => persistLater(write))
    })
  }
  /** An open record at its limit: the library's journal is asked first (a committed act's result is
   *  taken over, R12-1); only an act it does not know expires; a failed read leaves the record open
   *  and is tried again (R13-1). The caller holds the record in `executions`. */
  const settleAtLimit = async <T>(rec: IntentRecord, spec: ActSpec): Promise<Result<T>> => {
    if (rec.state === 'journaled') return expire(rec)
    let known: Awaited<ReturnType<Holder['replay']>>
    try {
      known = await gate.run((h) => h.replay(rec.actId, when()), 'intent replay (at limit)')
    } catch {
      failedNow('journal', rec.actId)
      return { ok: false, error: { kind: 'infra', code: 'unknown-outcome', retryable: true } }
    }
    if (known.ok) return finishOk<T>(rec, { ...rec, state: 'running' }, spec, known.result.events)
    return expire(rec)
  }
  /** An open record that cannot settle (past its limit, or unknown to the library's journal): the text
   *  stays in the conversation as expired, "send as a new message"; a failed write is tried again
   *  after a pause (R10-3) */
  const expire = async <T>(rec: IntentRecord): Promise<Result<T>> => {
    try {
      await queue(async () => {
        // the record as it is now: one that settled meanwhile is not expired over (R13-3)
        const cur = await app.get<IntentRecord>('intents', rec.actId)
        if (cur && !isOpen(cur)) return
        await app.write(expireWrites(cur ?? rec, (await app.readAll()).log))
      })
      recovered('journal', rec.actId)
      await sync('intent expired').catch(() => undefined)
    } catch {
      failedNow('journal', rec.actId)
    }
    return { ok: false, error: { kind: 'unavailable', reason: 'later' } }
  }
  const executeOnce = async <T>(rec: IntentRecord, spec: ActSpec, mayBeHeld = false): Promise<Result<T>> => {
    const input = rec.input ?? {}
    const running: IntentRecord = { ...rec, state: 'running', attempts: rec.attempts + 1 }
    try {
      await putIntent(running)
    } catch (e) {
      const error = toAppError(e)
      // the record is journaled already: its inputs belong to the command service now, the outcome is
      // open (never "not taken": a caller would hand the text back and send another, review 421 R2-1);
      // the record keeps the state it had before this attempt (R11-2), recovery settles it
      if (error.kind !== 'locked') await notStarted(rec)
      return { ok: false, error: error.kind === 'locked' ? error : { kind: 'infra', code: 'unknown-outcome', retryable: true } }
    }
    void sync('intent running').catch(() => undefined)
    if (deps.faults?.hold) await deps.faults.hold('act:before', rec.actId)
    if (deps.faults?.killAt === 'after-journal') {
      // the process dies here: nothing after this point runs, the record stays `running`
      deps.faults.killAt = null
      return { ok: false, error: { kind: 'infra', code: 'unknown-outcome', retryable: true } }
    }
    // the limit holds at the act itself, whatever waited before (review 421 R8-1): past it the
    // library's act journal may have forgotten this actId
    if (expiresAt(rec) < timeNow()) return settleAtLimit<T>(running, spec)
    const act = async (): Promise<ActOutcome | 'unknown'> => {
      if (rec.state === 'journaled' || rec.policy !== 'replay') {
        // the act never started, or the human confirms it again (confirm-again, N3): it runs, the same
        // actId (a committed act answers its journaled result)
        // inSpan calls the act at once: it is put into the library's queue in this turn
        const run = () => inSpan(perf, 'act', () => gate.run((h) => spec.run(h, input, { when: rec.when, actId: rec.actId }, actContext), `act ${rec.command}`), rec.command)
        if (!(mayBeHeld && rec.command === 'send')) return run()
        // a send whose draft may be held: its line is read and its act put into the library's queue in one
        // task of the serial queue, where a block's journal holds the line (CONTACT-ORDER.md "A block ends
        // the wait"). Held as blocked: nothing starts. Otherwise the act stands in the library's queue
        // before the act of any block whose journal comes after; its result is awaited outside
        const started = await queue(async () => {
          const line = await app.get<LogLine>('log', `msg:out:${String(input.draftKey)}`)
          if (line?.kind === 'message' && line.held === 'blocked') return null
          const act = run()
          act.catch(() => undefined)
          return { act }
        })
        return started ? started.act : { ok: false, code: 'blocked' }
      }
      // the act may have committed: the library's journal says, nothing runs blind (R10-1)
      const rp = await gate.run((h) => h.replay(rec.actId, when()), 'intent replay')
      return rp.ok ? ({ ok: true, events: rp.result.events } as ActResult) : 'unknown'
    }
    let r: ActOutcome
    try {
      const step = await act()
      if (step === 'unknown') return expire(running)
      r = step
    } catch (e) {
      const error = toAppError(e)
      if (error.kind !== 'locked') await unknownOutcome(running)
      return { ok: false, error: error.kind === 'locked' ? error : { kind: 'infra', code: 'unknown-outcome', retryable: true } }
    }
    if (!r.ok) {
      const error = mapActError(r.code)
      const code = r.code
      // the refusal is the library's answer and known here: its record is written until it holds; a
      // refusal commits nothing, so the library's journal could not tell it later (review 421 R4-2).
      // Written only while the record is still this attempt, never over a newer state: a line that went
      // out meanwhile stays (R11-1)
      const finish = async () => {
        await queue(async () => {
          const cur = await app.get<IntentRecord>('intents', rec.actId)
          if (cur && (cur.state !== 'running' || cur.attempts !== running.attempts)) return
          const lines: LogLine[] = []
          for (const l of spec.lines?.({ ok: false, code }, input, rec.when) ?? []) {
            const old = await app.get<LogLine>('log', l.id)
            // a line that went out stays, and one held as blocked keeps its reason (a refusal never
            // makes a held message sendable again)
            if (!(old?.kind === 'message' && (old.digest !== null || old.held === 'blocked'))) lines.push(l)
          }
          await app.write([
            { store: 'intents', key: rec.actId, value: { ...running, state: 'done', input: null, outcome: { ok: false, error }, finishedAt: now() } },
            clockWrite(),
            ...lines.map((l) => ({ store: 'log' as const, key: l.id, value: l })),
          ])
        })
      }
      // persistence is retried, publication is not part of it (a failed sync never repeats the write);
      // until it holds, the known answer is this record's alone: no recovery reads or expires it (R12-2)
      const written = () => {
        knownAnswer.delete(rec.actId)
        planJournal()
        return sync('act refused, written').catch(() => undefined)
      }
      await finish().then(written, () => {
        knownAnswer.add(rec.actId)
        persistLater(() => finish().then(written))
      })
      return { ok: false, error }
    }
    if (r.nextDueAt !== undefined) schedule(r.nextDueAt)
    return finishOk<T>(rec, running, spec, r.events, 'skipped' in r ? r.skipped : undefined)
  }
  /** a committed act's result: its projections and `done` in one transaction */
  const finishOk = async <T>(rec: IntentRecord, running: IntentRecord, spec: ActSpec, events: readonly HolderEvent[], skipped?: string): Promise<Result<T>> => {
    const input = rec.input ?? {}
    for (const e of events) {
      if (seen.has(e.eventId)) continue
      seen.add(e.eventId)
      pending.push(e)
    }
    try {
      const value = (await enrich(rec, spec.outcome(events, input), skipped)) as T
      // the act's own projections and `done` in one transaction (§3.4 step 4, N4, review 420 R1-1)
      const endWrite = startSpan(perf, 'finish.write')
      try {
        await queue(async () => {
          const writes = await finishWrites(rec, value, events)
          const lines = spec.lines?.({ ok: true, events }, input, rec.when) ?? []
          await app.write([
            ...writes,
            ...lines.map((l) => ({ store: 'log' as const, key: l.id, value: l })),
            { store: 'intents', key: rec.actId, value: { ...running, state: 'done', input: null, outcome: { ok: true, value }, finishedAt: now() } },
            clockWrite(),
          ])
        })
      } finally {
        endWrite?.()
      }
      // reports and acks that came in before the act's lines existed: the next sync reads them
      if (rec.command === 'showCard') {
        // A shown code returns without waiting for that sync: the verify flow takes the code from this
        // result (hooks/verify.ts), not from the read models. The connection ceremony (sharedConnectShow,
        // `sharedconnect.shown`) opens the code's wire from the commit's events, which the commit
        // subscriber hands to the carriage whatever the sync does. The card of encounter-scan
        // (`encounter.shown`) has its N in `displayed`, written with `done` above, and is announced at
        // the carrier below, before the result returns.
        void sync('act finished (code)').catch(() => undefined)
      } else {
        const endSync = startSpan(perf, 'finish.sync')
        try {
          await sync('act finished').catch(() => undefined)
        } finally {
          endSync?.()
        }
      }
      const endAfter = startSpan(perf, 'finish.after')
      try {
        // a card on display listens at the carrier from now on
        if (rec.command === 'showCard') await announceDisplayed().catch(() => undefined)
      } finally {
        endAfter?.()
      }
      return { ok: true, value }
    } catch {
      // committed in the library, not finished here: a repeat with the same actId returns the result
      await unknownOutcome(running)
      return { ok: false, error: { kind: 'infra', code: 'unknown-outcome', retryable: true } }
    }
  }

  /** the inputs as the journal compares them (canonical JSON of plain values) */
  /** an encounter act opens a relationship: with a custody carrier its card carries the delivery hint
   *  for C under a fresh N, drawn here and journaled with the act (carrier-offer.ts) */
  const withCarrier = (command: string, input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> =>
    // also for a connection ceremony (shared-connect): its acts take the offer as show and scan do
    deps.transport.kind === 'custody' && (command === 'showCard' || (command === 'confirmCard' && input.role === 'displayed'))
      ? { ...input, carrier: journaledOffer(deps.transport.carrier, entropy.bytes(32)) }
      : input
  /** the app in front, as the lifecycle says; without one (tests, the harness) always */
  let foreground = deps.lifecycle?.current?.() !== 'background'
  const offFront = (deregOnly ? undefined : deps.lifecycle)?.onState((st) => {
    foreground = st === 'active'
  }) ?? (() => {})
  undo.push(() => offFront())
  const actContext: ActContext = {
    offer: (raw) => carrierOffer(deps.rootIkm, raw),
    // the documents of a connection ceremony travel over the carrier's address, where the carrier has
    // wires for them (the VTI mediator): configuration, known also while the device is offline
    relays: sharedConnect && lease.kind === 'custody' ? [{ kind: 'tsp-mediator', address: lease.carrier }] : null,
    legacyCard: deps.ceremony === 'card',
    foreground: () => foreground,
    // the session's time: a deadline read by an act never runs back with the device clock; reading it moves
    // nothing (the act's journal entry and commit do)
    now: timeNow,
  }
  /** the gesture of an input: the journaled carrier offer (N) is the act's, never the gesture's */
  const gesture = (i: Readonly<Record<string, unknown>> | null) => {
    if (i === null) return null
    const { carrier: _offer, ...rest } = i
    void _offer
    return rest
  }
  /** two inputs of one gesture: a contact id in them is compared as the entry it stands for now (entries.ts).
   *  The inputs themselves are journaled and handed to the act as given: the library reads an alias itself,
   *  and for some acts the id says more than the person (counterVerify: which meeting's record) */
  const sameInput = (a: Readonly<Record<string, unknown>> | null, b: Readonly<Record<string, unknown>>) =>
    JSON.stringify(gesture(a === null ? a : entryInput(entries, a))) === JSON.stringify(gesture(structuredClone(entryInput(entries, b))))

  const intent = <T>(
    command: keyof typeof ACTS & string,
    given: string,
    givenDedupe: string,
    givenInput: Readonly<Record<string, unknown>>,
    preview?: CardPreview,
    opts: { auto?: boolean } = {},
  ): IntentHandle<T> => {
    // the command's target and key read by the entry its contact id stands for (entries.ts), before the
    // queue, the dedupe and the journal see them: a command on an alias is one on the person it stands for.
    // Its input stays as given (sameInput)
    const target = entryKey(entries, given)
    const dedupe = entryDedupe(entries, givenDedupe, givenInput.contactId, ACTS[command as keyof typeof ACTS]?.keyContact)
    const input = givenInput
    const spec = ACTS[command as keyof typeof ACTS]
    if (spec?.ordered) return orderedIntent<T>(spec, command, target, dedupe, input)
    const runningKey = runningUnder(dedupe)
    const running = runningKey === undefined ? undefined : inflight.get(runningKey)
    if (runningKey !== undefined && running) {
      // the same gesture joins; other inputs under the same key are refused, never taken (R9-3)
      if (inflightInput.has(runningKey) && !sameInput(inflightInput.get(runningKey) ?? null, input)) {
        return { actId: running.actId, done: Promise.resolve({ ok: false, error: { kind: 'refused', code: 'superseded' } }), journaled: Promise.resolve(false) }
      }
      return running as IntentHandle<T>
    }
    const actId = entropy.uuid() as ActId
    if (!spec || stopped || !gate.isOpen()) {
      return {
        actId,
        done: Promise.resolve({ ok: false, error: stopped || !gate.isOpen() ? { kind: 'locked' } : { kind: 'unavailable', reason: 'not-supported' } }),
        journaled: Promise.resolve(false),
      }
    }
    // whether the command service holds the gesture durably: the composer empties only then (20.10.)
    let taken: (v: boolean) => void = () => undefined
    const journaled = new Promise<boolean>((r) => (taken = r))
    let settleAfter: (() => void) | null = null
    const rec: IntentRecord = {
      actId,
      command: command as IntentRecord['command'],
      target,
      policy: spec.policyFor?.(input) ?? spec.policy,
      state: 'journaled',
      dedupe,
      input: structuredClone(withCarrier(command, input)),
      when: when(),
      createdAt: now(),
      attempts: 0,
      ...(preview ? { preview } : {}),
      ...(opts.auto ? { auto: true as const } : {}),
    }
    const done = (async (): Promise<Result<T>> => {
      try {
        // the same gesture while its record is still open (after a restart, or a held draft released
        // while its earlier act is being replayed): that record, its actId, never a second act
        if (deps.faults?.hold) await deps.faults.hold('journal:before', actId)
        const journal = [...(await app.readAll()).intents.values()] as IntentRecord[]
        // both sides read as the entries stand now, in this turn: the gesture's own key was read when it was
        // taken, and a join may have come while it waited here
        const key = keyNow(dedupe, input)
        const same = journal.filter((r) => r.dedupe !== undefined && keyNow(r.dedupe, r.input) === key)
        // a message whose record expired with an unknown outcome is spent: sending again is a new act
        // under a new draft key, never this one (review 421 R3-2); other gestures (a new card) are
        // new acts under their fixed key (R4-1)
        if (command === 'send' && same.some((r) => r.state === 'expired')) return { ok: false, error: { kind: 'refused', code: 'superseded' } }
        const open = same.find((r) => isOpen(r))
        if (open) {
          const openSpec = ACTS[open.command as keyof typeof ACTS]
          // the gesture with other inputs under the same key is refused, never the old inputs sent
          if (!sameInput(open.input, input)) return { ok: false, error: { kind: 'refused', code: 'superseded' } }
          // the same gesture is held by its open record
          taken(true)
          // an automatic release (a held draft) never runs an open record: the command service settles it
          // once this gesture let go of its key (it held the key meanwhile, R10-1)
          if (opts.auto || open.policy !== 'replay' || !openSpec) {
            if (open.policy === 'replay' && openSpec) settleAfter = () => settle(open, openSpec)
            return { ok: false, error: { kind: 'unavailable', reason: 'in-flight' } }
          }
          // the human again: past the manual limit (§3.4 "Retry-Frist", review 421 R2-2) nothing runs again;
          // the attempt asks the library's journal first and takes a committed result over (settleAtLimit),
          // the one rule of this gesture, confirmIntent and retryIntent
          return execute<T>(open, openSpec)
        }
        // a draft that went out already is not sent twice (the same draft key after its intent ended)
        if (command === 'send') {
          const line = await app.get<LogLine>('log', `msg:out:${String(input.draftKey)}`)
          // only the same text to the same contact: other inputs under a used key are refused (R8-3)
          if (line?.kind === 'message' && line.digest !== null && (line.text !== String(input.text) || entries(line.contactId) !== entries(String(input.contactId)))) {
            return { ok: false, error: { kind: 'refused', code: 'superseded' } }
          }
          if (line?.kind === 'message' && line.digest !== null) {
            taken(true)
            return { ok: true, value: spec.outcome([], input) as T }
          }
          // its record expired and left the journal, the line says "expired": sending it again is a new
          // message under a new draft key, never this one (R3-2)
          if (line?.kind === 'message' && line.status?.phase === 'expired') return { ok: false, error: { kind: 'refused', code: 'superseded' } }
        }
        // journal before the first effect (§3.4 step 2)
        await putIntent(rec)
      } catch (e) {
        return { ok: false, error: toAppError(e) }
      }
      // the act starts (its `running` write is under way), the record shows in this turn, before the act
      // can reach the library, and the composer empties with it on screen
      const act = execute<T>(rec, spec, true)
      showJournaled(rec)
      taken(true)
      return act
    })().finally(() => {
      // a newer gesture under the same key may hold it by now (R3-1)
      if (inflight.get(dedupe) === handle) {
        inflight.delete(dedupe)
        inflightInput.delete(dedupe)
      }
      // every refusal before the journal: not taken (a resolved promise keeps its first answer)
      taken(false)
      settleAfter?.()
    })
    const handle: IntentHandle<T> = { actId, done, journaled }
    inflight.set(dedupe, handle as IntentHandle<unknown>)
    inflightInput.set(dedupe, structuredClone(input))
    return handle
  }

  const findIntent = async (actId: ActId) => app.get<IntentRecord>('intents', actId)

  const confirmIntent = <T>(actId: ActId): IntentHandle<T> => {
    const key = `confirm|${actId}`
    const running = inflight.get(key)
    if (running) return running as IntentHandle<T>
    const done = (async (): Promise<Result<T>> => {
      const rec = await findIntent(actId)
      const spec = rec ? ACTS[rec.command as keyof typeof ACTS] : undefined
      if (!rec || !spec || rec.state !== 'needs-confirmation') return { ok: false, error: { kind: 'refused', code: 'decision-gone' } }
      // past the limit, too: the attempt asks the library's journal first and takes a committed result
      // over with its writes; only an act it does not know expires (settleAtLimit, as the recovery)
      return execute<T>(rec, spec)
    })().finally(() => inflight.delete(key))
    const handle = { actId, done }
    inflight.set(key, handle as IntentHandle<unknown>)
    return handle
  }

  const retryIntent = <T>(actId: ActId): IntentHandle<T> => {
    const key = `retry|${actId}`
    const running = inflight.get(key)
    if (running) return running as IntentHandle<T>
    const done = (async (): Promise<Result<T>> => {
      const rec = await findIntent(actId)
      const spec = rec ? ACTS[rec.command as keyof typeof ACTS] : undefined
      // the contact's queue is run; the answer is this record's (#484); a record a newer gesture
      // superseded stays as it is
      if (rec && spec?.ordered) return (isOpen(rec) ? recoverOrdered(rec.target, actId) : Promise.resolve({ ok: false, error: { kind: 'refused', code: 'superseded' } })) as Promise<Result<T>>
      // a replay of the same record already runs: join it
      const joinedKey = rec?.dedupe ? runningUnder(keyNow(rec.dedupe, rec.input)) : undefined
      const joined = joinedKey === undefined ? undefined : inflight.get(joinedKey)
      if (joined) return joined.done as Promise<Result<T>>
      if (!rec || !spec || rec.policy !== 'replay' || (rec.state !== 'outcome-unknown' && rec.state !== 'partial')) return { ok: false, error: { kind: 'refused', code: 'superseded' } }
      // past the limit, too: the attempt asks the library's journal first and takes a committed result
      // over with its writes; only an act it does not know expires (settleAtLimit, as the recovery)
      return execute<T>(rec, spec)
    })().finally(() => inflight.delete(key))
    const handle = { actId, done }
    inflight.set(key, handle as IntentHandle<unknown>)
    return handle
  }

  const discardIntent = async (actId: ActId): Promise<Result> => {
    const rec = await findIntent(actId)
    if (!rec || !isOpen(rec)) return { ok: false, error: { kind: 'refused', code: 'decision-gone' } }
    // a record of the contact order is completed, never dropped: a partial state would stay (CONTACT-ORDER.md)
    if (ordered(rec)) return { ok: false, error: { kind: 'unavailable', reason: 'not-supported' } }
    await queue(() => putIntent({ ...rec, state: 'expired', input: null, finishedAt: now() }))
    await sync('intent discarded').catch(() => undefined)
    return { ok: true, value: undefined }
  }

  /** After unlocking (§3.4 "Wiederanlauf"): never runs an encounter act without the human (N3). */
  /** An open intent past the manual limit is never run again. An own message keeps its text in the
   *  conversation as expired, with "send as a new message" (review 421 R2-3, 20.10.); its inputs leave
   *  the journal. */
  const expireWrites = (r: IntentRecord, log: ReadonlyMap<string, unknown>): AppWrite[] => {
    const writes: AppWrite[] = [{ store: 'intents', key: r.actId, value: { ...r, state: 'expired', input: null, finishedAt: when() } }]
    if (r.command === 'send' && r.input) {
      const id = `msg:out:${String(r.input.draftKey)}`
      const line = log.get(id) as LogLine | undefined
      // a line that went out stays; one held as blocked keeps the reason it shows (it is no more sent than
      // an expired one, and the block is why)
      if (!(line?.kind === 'message' && (line.digest !== null || line.held === 'blocked'))) {
        writes.push({ store: 'log', key: id, value: ownMessageLine(r.input, Math.floor(r.when / 1000) * 1000, { status: { phase: 'expired' } }) })
      }
    }
    return writes
  }

  /** What passed its limit while the session ran expires here too, not only at opening (R8-4); the
   *  timer comes back at the next limit of an open record, without activation or network (R9-4). */
  const expireOpen = async (purgeOnly = false): Promise<void> => {
    if (stopped) return
    const all = [...(await readJournal()).intents.values()] as IntentRecord[]
    // records of the contact order never expire: their recovery completes them (CONTACT-ORDER.md)
    const open = all.filter((r) => isOpen(r) && !ordered(r) && !executing.has(r.actId) && !knownAnswer.has(r.actId))
    const past = open.filter((r) => expiresAt(r) < timeNow())
    forget('journal', (what) => what !== PASS && what !== PURGE && !all.some((r) => r.actId === what && isOpen(r)))
    const due = purgeOnly ? [] : past
    // every record at its limit is settled through the journal lookup, claimed before it starts (R13-3)
    for (const r of due) {
      const spec = ACTS[r.command as keyof typeof ACTS]
      if (!spec || executing.has(r.actId) || waits('journal', r.actId)) continue
      const p = settleAtLimit(r, spec).finally(() => executions.delete(r.actId))
      executions.set(r.actId, p)
      await p
    }
    // finished records leave the journal at their retention, also while the session runs
    const doneUntil = (r: IntentRecord) => (r.finishedAt ?? r.createdAt) + DONE_RETENTION_MS
    // with those that ended just now: their retention begins
    const finished = (due.length > 0 ? ([...(await readJournal()).intents.values()] as IntentRecord[]) : all).filter((r) => !isOpen(r))
    const purge = finished.filter((r) => doneUntil(r) < timeNow())
    if (purge.length > 0) {
      await queue(async () => {
        if (waits('journal', PURGE)) return
        try {
          await app.write(purge.map((r) => ({ store: 'intents' as const, key: r.actId, value: null })))
        } catch {
          // nothing else waits for it: the records that are open go on
          failedNow('journal', PURGE)
          return
        }
        recovered('journal', PURGE)
      })
      await sync('journal purged').catch(() => undefined)
    }
    // a record past its limit names no time: settled above, or left to the round whose resume completes
    const next = Math.min(...open.filter((r) => !past.includes(r)).map((r) => expiresAt(r) + 1), ...finished.filter((r) => !purge.includes(r)).map((r) => doneUntil(r) + 1))
    if (Number.isFinite(next)) schedule(next)
  }


  const recover = async () => {
    const snap = await app.readAll()
    const writes: AppWrite[] = []
    for (const v of snap.intents.values()) {
      const r = v as IntentRecord
      const t = when()
      if (!isOpen(r)) {
        if ((r.finishedAt ?? r.createdAt) + DONE_RETENTION_MS < t) writes.push({ store: 'intents', key: r.actId, value: null })
        continue
      }
      // a record being settled right now (a lookup since the resume) is that settlement's
      if (executing.has(r.actId)) continue
      // a record at its limit is settled after the resume, through the journal lookup (R13-2)
      if (expiresAt(r) < t) continue
      if (r.policy === 'discard') writes.push({ store: 'intents', key: r.actId, value: { ...r, state: 'expired', input: null, finishedAt: t } })
      else if (r.policy === 'confirm-again') {
        if (r.state !== 'needs-confirmation') writes.push({ store: 'intents', key: r.actId, value: { ...r, state: 'needs-confirmation' } })
      }
      // a replay record waits for the first completed resume of this opening (due → replayOpen, R10-1)
    }
    if (writes.length) await app.write(writes)
  }

  /** Messages the app held unsent because the relationship was not ready (Message Tasks 5.1) go
   *  out once the contact view says canMessage; the same draft key, a new act. Called after the take-over
   *  is written: a message a block ended the wait of is held as blocked by then (ingest) and stays. */
  const sendHeld = (contacts: readonly ContactView[]) => {
    if (stopped) return
    const ready = new Set(contacts.filter((c) => c.canMessage && !c.blocked).map((c) => c.id))
    const entry = entryIds(contacts)
    void app.readAll().then((snap) => {
      for (const v of snap.log.values()) {
        const l = v as LogLine
        // held under an id that is an alias now: the entry it joined decides
        if (l.kind !== 'message' || l.dir !== 'out' || l.held !== 'not-ready' || !ready.has(entry(l.contactId)) || l.draftKey === null) continue
        intent('send', l.key, `send|${l.draftKey}`, { contactId: l.contactId, text: l.text, draftKey: l.draftKey, ...(l.replyTo ? { replyTo: l.replyTo } : {}) }, undefined, { auto: true })
      }
    })
  }

  const markRead = (key: string, upTo: string) => {
    void queue(async () => {
      if (stopped) return false
      // the line of the item, so the mark uses the conversation's own order (R1-4)
      // the conversation of a person joined from two contacts holds the lines filed under each: reading it
      // marks them all, under every key lines of the person are filed under (the entry's and its aliases').
      // A mark set in one of them before the join stays that conversation's alone
      const own = entryKey(entries, key)
      const line = await app.get<LogLine>('log', upTo)
      if (!line || entryKey(entries, line.key) !== own) return false
      const mark = orderKey(line)
      const reads = (await app.get<ReadMarks>('kv', KV.reads)) ?? {}
      const person = own.startsWith('c:') ? lastViews?.contacts.find((c) => c.id === own.slice(2)) : undefined
      const next = { ...reads }
      let changed = false
      for (const k of [own, ...(person?.aliases ?? []).map((a) => `c:${a}`)]) {
        const cur = next[k]
        if (cur && compareOrder(cur, mark) >= 0) continue
        next[k] = mark
        changed = true
      }
      if (!changed) return false
      await app.write([{ store: 'kv', key: KV.reads, value: next }])
      return true
    })
      .then((changed) => (changed ? sync('read marks') : undefined))
      .catch(() => undefined)
  }

  // ── reads ───────────────────────────────────────────────────────────────────────────────────
  /** The trigger link of a connection ceremony (shared-connect 0.1): read without the network; the name
   *  is the link's `_label`, unverified. An own link is this device's code. */
  const previewLink = async (raw: string): Promise<Result<CardPreview>> => {
    // a back-code answers one of this device's own shown codes: the name its proposal states (unverified)
    const back = await backCodeOf(raw).catch((e: unknown) => ({ error: toAppError(e) }))
    if (back && 'error' in back) return { ok: false, error: back.error }
    if (back) return { ok: true, value: { role: 'back', name: typeof back.propose.payload?.reason === 'string' ? back.propose.payload.reason : null, knownContact: null, self: false } }
    const read = await sc.readSharedConnectLink(raw.trim(), Math.floor(timeNow() / 1000)).catch(() => null)
    if (!read?.ok) return { ok: false, error: { kind: 'refused', code: read?.reason === 'expired' ? 'code-expired' : 'card-invalid' } }
    let mine: SharedConnectView | undefined
    try {
      mine = (await gate.run((h) => h.sharedConnect(), 'ceremony sharedConnect view')).find((v) => v.id === read.link.id)
    } catch (e) {
      return { ok: false, error: toAppError(e) }
    }
    const value = { role: 'displayed' as const, name: read.link.label ?? null, knownContact: null, self: mine?.role === 'inviter' }
    // the very link this device's camera answered, its ceremony open: resumed from the stored ceremony (the
    // name, the other side, the end are its own; the core gives the same back-code and opens nothing twice).
    // A link under the same handle with other data is not that link
    if (mine?.role === 'responder' && mine.status === 'open' && mine.channel === 'scan') {
      const same = sc.sameVid(mine.link.from, read.link.from.did) && mine.link.exp === read.link.exp && (mine.link.label ?? null) === (read.link.label ?? null)
      if (!same) return { ok: false, error: { kind: 'refused', code: 'card-invalid' } }
      return { ok: true, value: { ...value, name: mine.name, answered: mine.id as ConnectionId } }
    }
    // any other link this device answered before is spent (one code, one ceremony)
    if (mine?.role === 'responder') return { ok: false, error: { kind: 'refused', code: 'code-used' } }
    return { ok: true, value }
  }

  /** A back-code (shared-connect without a carrier, lib 0.22.0) and the own open shown code it answers: the
   *  responder's card in it is made for that one code (`backCardChallenge`), so it names the enactment;
   *  null for anything else, also a back-code for no code of this device or one without a card */
  const backCodeOf = async (raw: string): Promise<{ id: string; propose: { issuer?: unknown; payload?: { reason?: unknown } } } | null> => {
    const code = raw.trim()
    if (!code.includes(sc.BACK_PATH)) return null
    const open = (await gate.run((h) => h.sharedConnect())).filter((v) => v.role === 'inviter' && v.status === 'open')
    for (const v of open) {
      const read = await sc.readBackCode(code, { did: v.did, id: v.id }).catch(() => null)
      if (read?.card) return { id: v.id, propose: read.propose }
    }
    return null
  }
  /** the inviter's camera read a back-code. The kind is the one write's own result (`sharedConnectReadBack`),
   *  never a view read before or after it: a code past its link's end is expired before anything is
   *  written; the write's `sharedconnect.pending` is `taken`, its `sharedconnect.refused` is `refused`; a
   *  write that reports neither took nothing new (the core absorbed the very proposal it holds, or the
   *  ceremony had ended): `again`, and what the ceremony stands at is its state in the next bundle */
  const readBackCode = async (raw: string): Promise<Result<BackRead>> => {
    try {
      const back = await backCodeOf(raw)
      if (!back || typeof back.propose.issuer !== 'string') return { ok: true, value: { kind: 'no-match' } }
      const connection = back.id as ConnectionId
      const before = (await gate.run((h) => h.sharedConnect(), 'ceremony sharedConnect view')).find((x) => x.id === back.id)
      if (!before) return { ok: true, value: { kind: 'no-match' } }
      if (timeNow() > proposalValidUntil(before.link)) return { ok: true, value: { kind: 'expired', connection } }
      const r = await gate.run((h) => h.sharedConnectReadBack(back.id, raw.trim(), when()), 'ceremony sharedConnectReadBack')
      if (!r.ok) return { ok: false, error: mapActError(r.code) }
      schedule(r.nextDueAt)
      const no = r.events.find((e): e is Extract<HolderEvent, { type: 'sharedconnect.refused' }> => e.type === 'sharedconnect.refused')
      const taken = r.events.some((e) => e.type === 'sharedconnect.pending' && e.id === back.id)
      // published before the answer: the flow judges the ceremony's newest state
      await sync('ceremony read back')
      if (no) return { ok: true, value: { kind: 'refused', connection, reason: no.reason } }
      return { ok: true, value: { kind: taken ? 'taken' : 'again', connection } }
    } catch (e) {
      return { ok: false, error: toAppError(e) }
    }
  }

  const previewCard = async (raw: string): Promise<Result<CardPreview>> => {
    const card = decodeCardLink(raw)
    if (!card) return previewLink(raw)
    if ((await cardOk(card)) !== null) return { ok: false, error: { kind: 'refused', code: 'card-invalid' } }
    const sent = typeof card.sentTo === 'string'
    const challenge = (card.challenge ?? null) as { value?: unknown; issuedAt?: unknown } | null
    const encounters = (await app.get<EncounterCache>('kv', KV.encounters)) ?? EMPTY_ENCOUNTERS
    const self = !sent && typeof challenge?.value === 'string' && Object.hasOwn(encounters.own, challenge.value)
    // the session's time: a card shown as expired stays so after the clock went back
    if (!sent && !self && typeof challenge?.issuedAt === 'string' && Date.parse(challenge.issuedAt) + CHALLENGE_MAX_AGE < timeNow()) {
      return { ok: false, error: { kind: 'refused', code: 'code-expired' } }
    }
    return { ok: true, value: { role: sent ? 'sent' : 'displayed', name: typeof card.name === 'string' ? card.name : null, knownContact: null, self } }
  }

  /** confirm-again records already looked up in the library's journal by this opening */
  const lookedUp = new Set<string>()
  /** A confirm-again record whose act may have committed: a known result is taken over, an unknown one
   *  waits for the human's confirmation (architecture §3.4, review 421 R11-5) */
  const lookUp = async (rec: IntentRecord, spec: ActSpec) => {
    if (lookedUp.has(rec.actId) || executing.has(rec.actId)) return
    lookedUp.add(rec.actId)
    // the whole lookup holds the record: nothing else (recovery, a confirmation) touches it meanwhile
    const p = (async (): Promise<Result<unknown>> => {
      const rp = await gate.run((h) => h.replay(rec.actId, when()), 'intent replay (lookup)')
      if (!rp.ok) {
        // the library never committed it: the record waits for the human (N3). The lookup holds the record,
        // so recovery leaves it alone meanwhile and the lookup marks it itself
        if (rec.state !== 'needs-confirmation') {
          await queue(async () => {
            const cur = await app.get<IntentRecord>('intents', rec.actId)
            if (cur && cur.state === rec.state && cur.attempts === rec.attempts) await putIntent({ ...cur, state: 'needs-confirmation' })
          })
          void sync('intent needs confirmation').catch(() => undefined)
        }
        recovered('journal', rec.actId)
        return { ok: false, error: { kind: 'unavailable', reason: 'later' } }
      }
      // a result not yet written is looked up again (R12-3, `unknownOutcome`)
      return finishOk(rec, { ...rec, state: 'running' }, spec, rp.result.events)
    })().finally(() => executions.delete(rec.actId))
    executions.set(rec.actId, p)
    await p.catch(() => {
      lookedUp.delete(rec.actId)
      failedNow('journal', rec.actId)
    })
  }
  const replayOpen = async () => {
    if (stopped || !resumed) return
    await expireOpen()
    const snap = await readJournal()
    for (const v of snap.intents.values()) {
      const r = v as IntentRecord
      const spec = ACTS[r.command as keyof typeof ACTS]
      // the contact order completes its open records in their section, whatever their age (CONTACT-ORDER.md)
      if (spec?.ordered) {
        if (isOpen(r)) void recoverOrdered(r.target)
        continue
      }
      if (!spec || expiresAt(r) < timeNow() || waits('journal', r.actId)) continue
      if (r.policy === 'replay' && replayable(r)) settle(r, spec)
      else if (r.policy === 'confirm-again' && (r.state === 'needs-confirmation' || r.state === 'running' || r.state === 'outcome-unknown')) void lookUp(r, spec)
    }
  }
  let wasOnline = deps.transport.status.get().network === 'online'
  const offStatus = deregOnly
    ? () => undefined
    : deps.transport.status.subscribe(() => {
        const online = deps.transport.status.get().network === 'online'
        if (online && !wasOnline) {
          void track(journalPass(replayOpen))
          sharedConnect?.poke()
          // what waited for the network goes over again from the holder
          parked.clear()
          void offer()
        }
        wasOnline = online
      })
  undo.push(() => offStatus())
  const offLifecycle =
    (deregOnly ? undefined : deps.lifecycle)?.onState((st) => {
      if (st !== 'active' || stopped) return
      // coming back: the groups' members are asked again (due runs the request)
      groupsDue = true
      // and what failed is tried now, its pauses from the start
      for (const of of Object.values(pauses)) of.clear()
      void track(due())
      sharedConnect?.poke()
      void track(journalPass(replayOpen))
    }) ?? (() => undefined)
  undo.push(() => offLifecycle())

  // ── first bundle, recovery, catch-up ────────────────────────────────────────────────────────
  undo.push(endTimer)
  await syncStrict()
  if (!deregOnly) {
    // the deadlines first (tick; resume gives up what expired while closed), then the hand-over from
    // the holder's custody: nothing goes out before a resume of this opening completed (RLTP-DEL-6130);
    // the holder's time raises the app's high mark before any replay is weighed against a limit (R9-1)
    // an invalid journal goes before anything recovers from it
    await dropInvalidJournal()
    await due()
    await recover()
    await sync('opening')
    // a card displayed before a restart and still valid gets its instance again
    await announceDisplayed()
  }

  /** The end of the opening up to the holder's close (TRANSPORT.md rule 4): new work is blocked, the
   *  running hand-overs end within a deadline, reception closes. */
  let ending: Promise<void> | null = null
  const end = () =>
    (ending ??= (async () => {
      stopped = true
      gate.close()
      sharedConnect?.stop()
      // the generation ends at once: an answer computed from now on is `later` (rule 3)
      deps.transport.deactivate()
      offStatus()
      offLifecycle()
      offFront()
      retryTimer?.()
      endTimer()
      // every timer of the opening, also the planned recoveries per contact (#428)
      cancelTimers()
      planned.clear()
      unsubscribe()
      // S2 within a deadline on the device clock (#430); the timer is cancelled when the calls ended first
      let cancelDrain: () => void = () => undefined
      await gate.drain(DRAIN_LIMIT_MS, (ms) => new Promise<void>((r) => (cancelDrain = clock.setTimer(clock.now() + ms, r))))
      cancelDrain()
      await deps.transport.stop()
    })())

  // The login at services (login.ts): the acts are the library's own, which keeps a decision in its
  // journal; the table of opened requests lives as long as this opening.
  const desk = loginDesk({
    run: (fn) => gate.run((h) => (h.login ? fn(h.login) : Promise.reject(new Error('the holder has no login'))), 'login'),
    id: () => entropy.uuid(),
  })
  /** a decision may have written at the clock's time: the collector runs, as after every act, and keeps the
   *  high mark with what it writes. It is not waited for and reads no clock here: the answer stands as it is */
  const settled = async (answer: Promise<LoginAnswer>): Promise<LoginAnswer> => {
    const a = await answer
    if (a.kind !== 'undecided') void sync('login decided').catch(() => undefined)
    return a
  }
  const login: LoginDesk = { ...desk, confirm: (id, give) => settled(desk.confirm(id, give)), cancel: (id) => settled(desk.cancel(id)) }

  const session: Session = {
    ns,
    generation: deps.generation,
    models: () => models,
    intent,
    confirmIntent,
    retryIntent,
    discardIntent,
    previewCard,
    entryOf: (contactId: string) => entries(contactId),
    stockReport: async () => {
      try {
        return stockReport(await r.store.state())
      } catch {
        return null
      }
    },
    readBackCode,
    login,
    async logins() {
      try {
        return { ok: true, value: servicesOf(await gate.run((h) => h.logins(), 'login logins view')) }
      } catch (e) {
        return { ok: false, error: toAppError(e) }
      }
    },
    markRead,
    async inboxSize() {
      return (await gate.run((h) => h.inbox(), 'inbox view')).length
    },
    async sentCard(contactId) {
      const encounters = (await app.get<EncounterCache>('kv', KV.encounters)) ?? EMPTY_ENCOUNTERS
      const person = lastViews?.contacts.find((c) => c.id === entries(contactId))
      return sentCardOf(encounters, [contactId, ...(person ? [person.id, ...person.aliases] : [])])
    },
    async setProfile(input, actId) {
      const r = await gate.run((h) => h.setProfile(input.image === undefined ? { name: input.name } : { name: input.name, image: input.image }, { when: when(), actId }), 'act setProfile')
      if (r.ok) schedule(r.nextDueAt)
      await sync('act setProfile')
    },
    async idle() {
      for (let i = 0; i < 3; i++) await queue(async () => undefined)
      await Promise.all([...sections.values()])
      await offering
      // and the holder calls running now get a moment to finish (a receive, a report, a due time); a call
      // held on purpose (tests) never blocks for long: callers that wait for rest loop (pair.settle).
      // The moment is counted in macrotask turns, never in wall time, so a seeded run replays alike on
      // a fast machine and under load (#429)
      await gate.drain(30, async (turns) => {
        for (let i = 0; i < turns; i++) await new Promise((r) => setTimeout(r, 0))
      })
      // a call that ended meanwhile may have committed and asked for a sync: that sync is queued work too
      await queue(async () => undefined)
    },
    transportBusy: () => (deps.transport.kind === 'custody' ? deps.transport.busy() : 0) + (sharedConnect?.busy() ?? 0),
    timerBusy: () => background,
    holderBusy: () => gate.running(),
    offer() {
      if (deregOnly) return
      parked.clear()
      void offer()
      // the wires of the open shared-connect enactments, from the holder's view
      sharedConnect?.resume()
    },
    queued,
    carriage: deps.transport.kind === 'custody' ? deps.transport.carriage : writableStore<Carriage>({ contacts: {}, open: 0, lastReceiveAt: null }),
    invitations: sharedConnect?.wires ?? writableStore<Readonly<Record<string, 'connected' | 'connecting' | 'unreachable'>>>({}),
    async quiesce() {
      await end()
      // a failed close is tried again by close()
      await closeHolder().catch(() => undefined)
    },
    seal() {
      seal.sealed = true
    },
    async close() {
      models = null
      await end()
      // the store closes, and the writer lock or the next opening may follow, only once the holder's
      // running operation finished (lib 0.6.0 close: until then it may still commit); a failed close
      // rejects, keeps the stores open and is tried again by the next close; a timeout of quiesce's
      // attempt counts for this close too (one 2 s window per shutdown), the next close opens a new one
      try {
        await closeHolder()
      } catch (e) {
        if (e instanceof HolderCloseTimeout) holderClosed = null
        throw e
      }
      store.close()
      app.close()
    },
  }
  return session
}

/** Ephemeral app events (§2.5) from library events; what stays comes through the bundle. */
function toAppEvent(e: HolderEvent): AppEvent | null {
  const base = { eventId: e.eventId, ...(e.actId ? { actId: e.actId as ActId } : {}) }
  switch (e.type) {
    case 'encounter.accepted':
      return e.mutual ? { ...base, type: 'encounter.mutual', contactId: e.contactId as ContactId, isNew: true } : null
    case 'prompt.opened':
      if (e.kind === 'shared-connect-confirm') return { ...base, type: 'decision.opened', decision: e.promptId as never, kind: 'connect-confirm' }
      return e.kind === 'encounter-confirm' ? { ...base, type: 'decision.opened', decision: e.promptId as never, kind: 'encounter-confirm' } : null
    case 'trust.received':
      return { ...base, type: 'trust.received', contactId: e.contactId as ContactId }
    case 'message.received':
      return { ...base, type: 'message.received', key: `c:${e.contactId}`, messageId: `msg:in:${e.inboxId}` as MessageId }
    default:
      return null
  }
}

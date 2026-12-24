// The real adapter on @real-life/trust-protocol (architecture §3.1). The only place in src/ that may
// import the library (enforced by .dependency-cruiser.cjs and ESLint). Pinned to 0.9.0 exactly.
//
// createRltpPort composes the identity runtime (adapters/identity) with the holder host of this
// adapter and serves the app port from the current session. This step covers the encounter
// (show, preview, scan or capture, counter-step, decide on encounter-confirm), the contact read
// models and 1:1 messages (send with held drafts, inbox take-over, sender status); reporting and
// blocking follow (TODO.md).

import { petnameOf, sharedConnect as sc } from '@real-life/trust-protocol'
import type { RetryPolicy } from '@real-life/trust-protocol'
import type {
  ActId,
  CardRef,
  AppEvent,
  AppPort,
  AppStores,
  Capabilities,
  Connectivity,
  ContactDetail,
  Conversation,
  GroupDetail,
  IntentHandle,
  IntentView,
  InteropProbe,
  Loadable,
  MessageItem,
  ReadStore,
  Result,
  TrustCommands,
  WritableStore,
} from '../../port'
import { LOADING, ready, writableStore } from '../../port'
import { diagnosticLog, type DiagnosticLog } from './diagnostics'
import type { IdentityPlatform } from '../../platform/ports'
import { createIdentityRuntime, type IdentityRuntime } from '../identity'
import { decodeCardLink } from './card-link'
import { rltpHolderHost } from './host'
import type { ReadModels } from './projection'
import type { HolderOpener, RltpFaults, Session } from './session'
import { webLockWriter, type SingleWriter } from './single-writer'
import type { Transport } from './transport'
import type { MediatorCarrier } from './carrier-mediator'
import { inSpan, type PerfProbe } from './perf'

export { memoryCarrier, unconfiguredTransport, type MemoryCarrier, type Transport } from './transport'
export { mediatorTransport, CARRIER_TICK_MS, type MediatorCarrier, type MediatorCarrierConfig } from './carrier-mediator'
export { webLockWriter, type SingleWriter } from './single-writer'
export { CARD_LINK_PREFIX } from './card-link'
export { appDbName, holderDbName, type RltpFaults } from './session'
export { createPerfProbe, type MemoryPerfProbe, type PerfProbe, type PerfSnapshot } from './perf'
/** the holder codec of the library this adapter is built on (the harness names it in stock snapshots) */
export { CODEC as HOLDER_CODEC } from '@real-life/trust-protocol'

export interface RltpDeps {
  readonly identity: IdentityPlatform
  readonly idb: IDBFactory
  /** the device carrier: the VTI mediator, or one that takes single documents (memory, unconfigured) */
  readonly transport: Transport | MediatorCarrier
  /** default: the Web Lock `wot-v3-holder` over navigator.locks */
  readonly writer?: SingleWriter
  readonly retry?: Partial<RetryPolicy>
  readonly subtle?: SubtleCrypto
  /** tests and harness only */
  readonly faults?: RltpFaults
  /** the ceremony a shown code starts: 'shared-connect', the one ceremony of the app (the default; with
   *  a carrier in reach or not: lib 0.22.0 opens both contacts from the link and the back-code). 'card'
   *  only for tests and the harness: the card of encounter-scan as the app showed it before, so that the
   *  paths that read such cards and keep the contacts and confirmations they made stay exercised. No
   *  build passes it; codes of both kinds are read either way */
  readonly ceremony?: 'shared-connect' | 'card'
  /** foreground / background of the app (LifecyclePort.onState) */
  readonly lifecycle?: { onState(cb: (s: 'active' | 'background') => void): () => void; current?(): 'active' | 'background' }
  /** the interop probe of the developer area (interop-probe.ts): only a build that enables it passes one */
  readonly interop?: InteropProbe
  /** the measuring probe of the harness (perf.ts); no build passes one */
  readonly perf?: PerfProbe
  /** the harness opens the holder on another store (SessionDeps.holderOpener); no build passes it */
  readonly holderOpener?: HolderOpener
}

export interface RltpPort extends AppPort {
  readonly runtime: IdentityRuntime
  /** what the adapter met, codes only (tests and the harness, architecture §2.6), and the stock of the
   *  open session in numbers (null when none is open) */
  readonly diagnostics: DiagnosticLog & { stock(): Promise<readonly string[] | null> }
  /** the open session (tests and the harness) */
  session(): Session | null
}

const CAPABILITIES: Capabilities = {
  messaging: true,
  groupMessaging: false,
  // report: a mail draft to the publisher (paper §6), built in the app; block in the holder state (§7)
  report: true,
  block: 'full',
  leaveGroup: true,
  vouchThresholdAboveOne: false,
  candidacyVisibility: false,
  introduce: 'later',
  push: false,
}

const NOT_SUPPORTED = { ok: false, error: { kind: 'unavailable', reason: 'not-supported' } } as const
const LOCKED = { ok: false, error: { kind: 'locked' } } as const

export function createRltpPort(deps: RltpDeps): RltpPort {
  const { clock, entropy } = deps.identity
  const diagnostics = diagnosticLog(() => entropy.uuid())
  let models: ReadModels | null = null
  let session: Session | null = null

  const loadable = <T>(pick: (m: ReadModels) => T): Loadable<T> => (models ? ready(pick(models), models.revision) : LOADING)
  const top = {
    contacts: writableStore(loadable((m) => m.contacts)),
    groups: writableStore(loadable((m) => m.groups)),
    decisions: writableStore(loadable((m) => m.decisions)),
    connections: writableStore(loadable((m) => m.connections)),
    candidacies: writableStore(loadable(() => [] as never[])),
    profile: writableStore(loadable((m) => m.profile)),
    standing: writableStore(loadable((m) => m.standing)),
    visibility: writableStore(loadable((m) => m.visibility)),
    blocked: writableStore(loadable((m) => m.blocked)),
    reports: writableStore(loadable(() => [] as never[])),
  }
  const intents = writableStore<readonly IntentView[]>([])
  const connectivity = writableStore<Connectivity>({ network: 'unknown', carrier: 'not-configured', queued: 0, open: 0, carriage: {}, lastReceiveAt: null, projection: 'current', clock: 'ok' })
  const conversations = new Map<string, WritableStore<Loadable<Conversation>>>()
  const details = new Map<string, WritableStore<Loadable<ContactDetail | null>>>()
  const reportables = new Map<string, WritableStore<Loadable<readonly MessageItem[]>>>()
  const groupDetails = new Map<string, WritableStore<Loadable<GroupDetail | null>>>()
  const groupValue = (id: string): Loadable<GroupDetail | null> => loadable((m) => m.groupDetails.get(id) ?? null)
  const conversationValue = (key: string): Loadable<Conversation> => {
    if (!models) return LOADING
    const c = models.conversations.get(key as Conversation['key'])
    return c ? ready(c, models.revision) : { status: 'error', error: { kind: 'refused', code: 'unknown-contact' } }
  }
  const detailValue = (id: string): Loadable<ContactDetail | null> => loadable((m) => m.contactDetails.get(id) ?? null)
  const reportableValue = (id: string): Loadable<readonly MessageItem[]> => loadable((m) => m.reportable.get(id) ?? [])

  const publish = (next: ReadModels | null) => {
    models = next
    // atomic swap (§2.1 rule 6): every cache first, notifications follow in one microtask
    top.contacts.set(loadable((m) => m.contacts))
    top.groups.set(loadable((m) => m.groups))
    top.decisions.set(loadable((m) => m.decisions))
    top.connections.set(loadable((m) => m.connections))
    top.candidacies.set(loadable(() => []))
    top.profile.set(loadable((m) => m.profile))
    top.standing.set(loadable((m) => m.standing))
    top.visibility.set(loadable((m) => m.visibility))
    top.blocked.set(loadable((m) => m.blocked))
    top.reports.set(loadable(() => []))
    intents.set(next?.intents ?? [])
    for (const [k, s] of conversations) s.set(conversationValue(k))
    for (const [k, s] of details) s.set(detailValue(k))
    for (const [k, s] of reportables) s.set(reportableValue(k))
    for (const [k, s] of groupDetails) s.set(groupValue(k))
  }

  const listeners = new Set<(e: AppEvent) => void>()
  let unwatchTransport: (() => void) | null = null
  const host = rltpHolderHost({
    idb: deps.idb,
    clock,
    entropy,
    transport: deps.transport,
    writer: deps.writer ?? webLockWriter(globalThis.navigator?.locks),
    ...(deps.retry ? { retry: deps.retry } : {}),
    ...(deps.subtle ? { subtle: deps.subtle } : {}),
    ...(deps.faults ? { faults: deps.faults } : {}),
    ...(deps.ceremony ? { ceremony: deps.ceremony } : {}),
    diagnostics,
    ...(deps.lifecycle ? { lifecycle: deps.lifecycle } : {}),
    ...(deps.perf ? { perf: deps.perf } : {}),
    ...(deps.holderOpener ? { holderOpener: deps.holderOpener } : {}),
    publish,
    emit: (e) => {
      for (const l of [...listeners]) l(e)
    },
    onCurrent: (s) => {
      // the diagnostic store is cleared on lock (port/diagnostics.ts)
      if (!s) diagnostics.clear()
      session = s
      unwatchTransport?.()
      unwatchTransport = null
      if (s) {
        const sync = () => {
          const c = s.carriage.get()
          connectivity.set({ ...connectivity.get(), ...deps.transport.status.get(), queued: s.queued.get(), open: c.open, carriage: c.contacts, lastReceiveAt: c.lastReceiveAt, invitations: s.invitations.get() })
        }
        sync()
        const offs = [deps.transport.status.subscribe(sync), s.queued.subscribe(sync), s.carriage.subscribe(sync), s.invitations.subscribe(sync)]
        unwatchTransport = () => {
          for (const off of offs) off()
        }
      }
    },
  })
  const runtime = createIdentityRuntime(deps.identity, host, deps.subtle ? { subtle: deps.subtle } : {})

  const fixed = <T>(v: T): ReadStore<T> => writableStore(v)
  const stores: AppStores = {
    identity: runtime.state,
    capabilities: fixed(CAPABILITIES),
    connectivity,
    intents,
    ...top,
    contact(id) {
      let s = details.get(id)
      if (!s) details.set(id, (s = writableStore(detailValue(id))))
      return s
    },
    conversation(key) {
      let s = conversations.get(key)
      if (!s) conversations.set(key, (s = writableStore(conversationValue(key))))
      return s
    },
    reportable(id) {
      let s = reportables.get(id)
      if (!s) reportables.set(id, (s = writableStore(reportableValue(id))))
      return s
    },
    group(id) {
      let s = groupDetails.get(id)
      if (!s) groupDetails.set(id, (s = writableStore(groupValue(id))))
      return s
    },
  }

  const handle = <T>(r: Result<T>): IntentHandle<T> => ({ actId: entropy.uuid() as ActId, done: Promise.resolve(r) })
  const unsupported = <T>(): IntentHandle<T> => handle(NOT_SUPPORTED as Result<T>)
  const withSession = <T>(fn: (s: Session) => IntentHandle<T>): IntentHandle<T> => (session ? fn(session) : handle(LOCKED as Result<T>))
  const later = <T>(): Promise<Result<T>> => Promise.resolve(NOT_SUPPORTED as Result<T>)

  const trust: TrustCommands = {
    showCard: () =>
      withSession((s) => {
        const h = s.intent<{ qr: string; expiresAt: number; card: CardRef | null }>('showCard', 'encounter', 'showCard', {})
        // the same invitation without the card, as the library renders it (null where there may be none)
        const done = h.done.then(async (r) => (r.ok ? { ...r, value: { ...r.value, compact: await inSpan(deps.perf, 'card.compact', () => sc.compactLink(r.value.qr)) } } : r))
        return { ...h, done }
      }),
    previewCard: async (raw) => (session ? session.previewCard(raw) : (LOCKED as Result<never>)),
    confirmCard(raw, origin) {
      return withSession((s) => {
        const card = decodeCardLink(raw)
        // no card: the trigger link of a connection ceremony; the holder reads and refuses it itself
        if (!card) {
          const link = raw.trim()
          return s.intent('confirmCard', 'encounter', `confirmCard|${link}`, { link, role: 'displayed', origin: origin ?? 'manual' }, { role: 'displayed', name: null, knownContact: null, self: false })
        }
        const role = typeof card.sentTo === 'string' ? 'sent' : 'displayed'
        const name = typeof card.name === 'string' ? card.name : null
        return s.intent('confirmCard', 'encounter', `confirmCard|${raw.trim()}`, { card, role }, { role, name, knownContact: null, self: false })
      })
    },
    showBackCode: (connection, link) => withSession((s) => s.intent('showBackCode', 'encounter', `showBackCode|${connection}${typeof link === 'string' ? '|card' : ''}`, { connection, ...(typeof link === 'string' ? { link } : {}) })),
    readBackCode: async (raw) => (session ? session.readBackCode(raw) : (LOCKED as Result<never>)),
    async sentCardFor(contactId) {
      const qr = session ? await session.sentCard(contactId) : null
      return qr ? { ok: true, value: { qr } } : { ok: false, error: { kind: 'refused', code: 'nothing-to-counter' } }
    },
    counterVerify(contactId) {
      return withSession((s) => {
        const open = s.models()?.decisions.find((d) => d.kind === 'encounter-confirm' && d.contactId === contactId)
        const input = open ? { contactId, promptId: open.id } : { contactId }
        return s.intent('counterVerify', `c:${contactId}`, `counterVerify|${contactId}`, input)
      })
    },
    decide(id, choice) {
      return withSession((s) => {
        const d = s.models()?.decisions.find((x) => x.id === id)
        const contactId = d?.kind === 'encounter-confirm' ? d.contactId : null
        return s.intent('decide', id, `decide|${id}`, { promptId: id, choice, ...(contactId ? { contactId } : {}) })
      })
    },
    giveTrust: (contactId) => withSession((s) => s.intent('giveTrust', `c:${contactId}`, `giveTrust|${contactId}`, { contactId })),
    withdrawTrust: (contactId) => withSession((s) => s.intent('withdrawTrust', `c:${contactId}`, `withdrawTrust|${contactId}`, { contactId })),
    setPaused: (contactId, paused) => withSession((s) => s.intent('setPaused', `c:${contactId}`, `setPaused|${contactId}|${paused ? 'on' : 'off'}`, { contactId, paused })),
    setClass: (contactId, cls, setting) => withSession((s) => s.intent('setClass', `c:${contactId}`, `setClass|${contactId}|${cls}|${setting}`, { contactId, cls, setting })),
    removeContact: unsupported,
    // the name as the gesture: the same name again finds the open record, another name is a new act
    renameContact: (contactId, name) => withSession((s) => s.intent('renameContact', `c:${contactId}`, `renameContact|${contactId}|${name ?? ''}`, { contactId, name })),
    contactName: (raw) => petnameOf(raw),
    send(key, text, draftKey) {
      return withSession((s) => {
        if (!key.startsWith('c:')) return unsupported()
        // the composer is closed for a blocked contact; nothing is journaled or kept (paper §7.4)
        // read by the entry the id stands for: a send under an alias meets the same refusal
        if (s.models()?.contactDetails.get(s.entryOf(key.slice(2)))?.blocked) return handle({ ok: false, error: { kind: 'refused', code: 'contact-blocked' } })
        return s.intent('send', key, `send|${draftKey}`, { contactId: key.slice(2), text, draftKey })
      })
    },
    // a failed document is not sent again (no controlled retry in the library, §2.7 N11): the UI offers
    // "send as new message", a new send with a new draft key
    retry: unsupported,
    markRead: (key, upTo) => session?.markRead(key, upTo),
    loadEarlier: later,
    // the name as the gesture: founding under the same name again finds the open record
    foundGroup: (input) => withSession((s) => s.intent('foundGroup', 'groups', `foundGroup|${input.name}`, { name: input.name, ...(typeof input.listed === 'boolean' ? { listed: input.listed } : {}) })),
    invite: (groupId, contactId) => withSession((s) => s.intent('invite', `g:${groupId}`, `invite|${groupId}|${contactId}`, { groupId, contactId })),
    vouch: (groupId, member) => withSession((s) => s.intent('vouch', `g:${groupId}|${member}`, `vouch|${groupId}|${member}`, { groupId, member })),
    leaveGroup: (groupId) => withSession((s) => s.intent('leaveGroup', `g:${groupId}`, `leaveGroup|${groupId}`, { groupId })),
    prepareReport: later,
    report: unsupported,
    block: (target) => withSession((s) => (target.kind === 'contact' ? s.intent('block', `c:${target.contactId}`, `block|${target.contactId}`, { contactId: target.contactId }) : unsupported())),
    unblock: (target) => withSession((s) => (target.kind === 'contact' ? s.intent('unblock', `c:${target.contactId}`, `unblock|${target.contactId}`, { contactId: target.contactId }) : unsupported())),
    mute: later,
    // the name as the gesture: the same name again finds the open record, a new name is a new act
    setProfile: (input) =>
      withSession((s) =>
        s.intent('setProfile', 'profile', `setProfile|${input.name}|${typeof input.image === 'string' ? `${input.image.length}:${input.image.slice(-32)}` : ''}`, {
          name: input.name,
          ...(typeof input.image === 'string' ? { image: input.image } : {}),
        }),
      ),
    introduce: unsupported,
    // the login at services (experimental): without a session the app is locked, and nothing is decided
    openLogin: async (raw) => (session ? session.login.open(raw) : { kind: 'refused', reason: 'closed' }),
    confirmLogin: async (id, give) => (session ? session.login.confirm(id, give) : { kind: 'undecided', code: 'closed' }),
    cancelLogin: async (id) => (session ? session.login.cancel(id) : { kind: 'undecided', code: 'closed' }),
    releaseLogin: (id) => session?.login.release(id),
    logins: async () => (session ? session.logins() : (LOCKED as Result<never>)),
  }

  return {
    stores,
    identity: runtime,
    trust,
    intents: {
      retryIntent: (actId) => withSession((s) => s.retryIntent(actId)),
      confirmIntent: (actId) => withSession((s) => s.confirmIntent(actId)),
      discardIntent: async (actId) => (session ? session.discardIntent(actId) : (LOCKED as Result)),
    },
    events: {
      subscribe(l) {
        listeners.add(l)
        return () => listeners.delete(l)
      },
    },
    ...(deps.interop ? { interop: deps.interop } : {}),
    runtime,
    session: () => session,
    diagnostics: {
      ...diagnostics,
      // the stock of the session that is open when the call began, and only while it still is: a report
      // that returns after a lock, or after another opening took its place, is not handed out
      stock: async () => {
        const s = session
        if (!s) return null
        const lines = await s.stockReport()
        return session === s ? lines : null
      },
    },
  }
}

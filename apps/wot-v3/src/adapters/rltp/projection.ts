// Projection (architecture §3.1 "Projektion"): pure, one consistent bundle → the port's read models.
// The library's views and the app-db part come from the same snapshot (session.ts); this function only
// maps. Structural sharing happens in the port's stores (writableStore).

import type { ContactView, GroupView, PendingJoinView, ProfileView, PromptView, SharedConnectView } from '@real-life/trust-protocol'
import { CHALLENGE_MAX_AGE, sharedConnect as sc } from '@real-life/trust-protocol'
import type {
  AnsweredCard,
  Availability,
  BlockedEntry,
  CardRef,
  Connection,
  ConnectionId,
  ContactActions,
  ContactDetail,
  ContactId,
  ContactListItem,
  Conversation,
  ConversationItem,
  ConversationKey,
  ConversationPreview,
  ConversationSummary,
  Decision,
  DecisionId,
  DecisionResolution,
  GroupDetail,
  GroupId,
  GroupInviter,
  GroupListItem,
  GroupMember,
  IntentView,
  MemberRef,
  MessageId,
  MessageItem,
  ProfileModel,
  Revision,
  TrustStandingSummary,
  TrustClass,
  VisibilityEntry,
} from '../../port'
import { compareOrder, orderKey, type DisplayedCards, type EncounterCache, type LedgerContact, type LogLine, type MessageLine, type ReadMarks } from './app-data'
import { DEPARTED } from './ingest'
import { proposalValidUntil } from './acts'
import { isOpen, type IntentRecord } from './journal'
import { entryIds, entryKey, type Entries } from './entries'

export interface ProjectionInput {
  readonly revision: Revision
  readonly now: number
  readonly timeZone: string
  readonly anchorShort: string
  readonly contacts: readonly ContactView[]
  readonly prompts: readonly PromptView[]
  readonly profile: ProfileView
  /** the holder's connection ceremonies (shared-connect enactments) */
  readonly connections?: readonly SharedConnectView[]
  /** by ceremony: whether its link names a relay (`relayedVia`, resolved by the session); absent: unknown
   */
  readonly relayed?: Readonly<Record<string, boolean | null>>
  /** the holder's groups, the personal community left out by the library */
  readonly groups?: readonly GroupView[]
  /** the invitations accepted and not answered by their inviters yet (lib pendingJoins) */
  readonly pendingJoins?: readonly PendingJoinView[]
  /** by group id: per member anchor, the anchors of the members that invited it (the library's
   *  `groupProvenance`); a group without an entry: the library holds no log of it */
  readonly provenance?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>
  readonly encounters: EncounterCache
  /** the cards displayed with a carrier offer, until their challenge ends (app-db `displayed`) */
  readonly displayed: DisplayedCards
  readonly lines: readonly LogLine[]
  readonly intents: readonly IntentRecord[]
  readonly reads: ReadMarks
  /** the profiles last shown, from the projection ledger: a blocked contact shows only these (6230) */
  readonly shown: Readonly<Record<string, LedgerContact>>
}

export interface ReadModels {
  readonly revision: Revision
  readonly contacts: readonly ContactListItem[]
  readonly contactDetails: ReadonlyMap<string, ContactDetail>
  readonly conversations: ReadonlyMap<ConversationKey, Conversation>
  /** per contact: the messages a report may select, hidden ones of a blocked contact included */
  readonly reportable: ReadonlyMap<string, readonly MessageItem[]>
  readonly decisions: readonly Decision[]
  readonly connections: readonly Connection[]
  readonly groups: readonly GroupListItem[]
  readonly groupDetails: ReadonlyMap<string, GroupDetail>
  readonly profile: ProfileModel
  readonly standing: TrustStandingSummary
  readonly visibility: readonly VisibilityEntry[]
  readonly blocked: readonly BlockedEntry[]
  readonly intents: readonly IntentView[]
}

/** the contact id of a connection ceremony's counterpart that gave no card: the ceremony's, prefixed */
/** the id prefix of another app's party: a complete connection ceremony that opened no contact */
export const FOREIGN = 'connect:'
export const foreignContactId = (connection: string): ContactId => `${FOREIGN}${connection}` as ContactId

/** whether a messaging identity (a link's `_from`, a proposal's issuer) names a relay its documents travel
 *  through: the library's full resolution (did:peer:2 and the long form of did:peer:4); null when it cannot
 *  be resolved (unknown, never an answer) */
export async function relayedVia(did: string): Promise<boolean | null> {
  const peer = await sc.parsePeer(did).catch(() => null)
  return peer ? peer.relays.length > 0 : null
}

/** `relayedVia` with a memory: a known answer is kept per DID, an identity not resolved (null) is asked again
 *  the next time */
export function relayCache(resolve: (did: string) => Promise<boolean | null> = relayedVia): (did: string) => Promise<boolean | null> {
  const known = new Map<string, boolean>()
  return async (did) => {
    const hit = known.get(did)
    if (hit !== undefined) return hit
    const read = await resolve(did)
    if (read !== null) known.set(did, read)
    return read
  }
}

/** One ceremony as the port shows it: every fact from the core's view of it (shared-connect-holder.ts
 *  `sharedConnectView`), nothing from a screen. `entry`: the entry an id stands for now (`entryIds`); the
 *  ceremony's contact is read through it */
export function connectionOf(v: SharedConnectView, relayed: boolean | null, entry: (id: string) => string = (id) => id): Connection {
  const contactId = v.contactId === null ? null : entry(v.contactId)
  return {
    id: v.id as ConnectionId,
    role: v.role,
    status: v.status,
    name: v.name,
    contactId: (contactId ?? (v.status === 'complete' ? foreignContactId(v.id) : null)) as ContactId | null,
    recognized: contactId !== null && contactId !== v.contactId,
    met: v.met,
    failure: v.failure ? { code: v.failure.code, message: v.failure.message } : null,
    spent: v.decline?.spent === true,
    closedAt: v.closedAt,
    camera: v.role === 'responder' ? v.channel === 'scan' : v.channel === 'displayed',
    accepted: v.accepted,
    backShown: v.backShown,
    relayed,
    theirDid: v.theirDid,
    expiresAt: v.link.exp * 1000,
    validUntil: proposalValidUntil(v.link),
    decision: (v.promptId ?? null) as DecisionId | null,
  }
}

const NO = (reason: Exclude<Availability, { ok: true }>['reason']): Availability => ({ ok: false, reason })
const OK: Availability = { ok: true }

/** one formatter per time zone: building one costs far more than formatting with it, and the
 *  projection formats the day of every line on every build */
const dayFormats = new Map<string, Intl.DateTimeFormat>()
export function localDay(at: number, timeZone: string): string {
  let f = dayFormats.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    dayFormats.set(timeZone, f)
  }
  return f.format(at)
}

/** running intents per target, for in-flight availability */
function runningTargets(intents: readonly IntentRecord[]): Set<string> {
  const s = new Set<string>()
  for (const r of intents) if (r.state === 'journaled' || r.state === 'running') s.add(`${r.command}|${r.target}`)
  return s
}

/** the requests a running counter-step answers: the one it names, else the encounter requests of the
 *  contact it was taken for, by that contact's id as the request names it (not read as an entry: a request
 *  is a meeting's, the library names its contact) */
function answering(intents: readonly IntentRecord[]): Set<string> {
  const s = new Set<string>()
  for (const r of intents) {
    if ((r.state !== 'journaled' && r.state !== 'running') || r.command !== 'counterVerify') continue
    s.add(typeof r.input?.promptId === 'string' ? `prompt|${r.input.promptId}` : `contact|${r.target}`)
  }
  return s
}

/** The own displayed card an encounter-confirm answers (E9): the line that holds a displayed card's N
 *  is the record of that card's challenge (VTI §1c RLTP-VTI-1260, the rule the carrier binds the card's
 *  instance by). A line is a carrier binding of a relationship of the contact: its own, or that of a
 *  relationship united into it. Exact, never inferred from timing: a contact none of whose lines holds
 *  the N of a card still in `displayed` answers none. */
function answeredCard(contact: ContactView | undefined, displayed: DisplayedCards): AnsweredCard | null {
  if (!contact) return null
  const nonces = new Set(contact.relationships.flatMap((r) => r.bindings.map((b) => b.carrierNonce.nonce)))
  for (const card of Object.values(displayed)) {
    if (nonces.has(card.nonce)) return { card: card.nonce as CardRef, validUntil: card.issuedAt + CHALLENGE_MAX_AGE }
  }
  return null
}

function decisionOf(p: PromptView, running: Set<string>, answered: Set<string>, contacts: ReadonlyMap<string, ContactView>, displayed: DisplayedCards, connections: readonly SharedConnectView[], now: number): Decision | null {
  const base = {
    id: p.id as DecisionId,
    openedAt: p.openedAt,
    expiresAt: p.expiresAt ?? null,
    // in flight: its own answer, or a counter-step that names it, or (an encounter request) the contact's
    // counter-step without a request. Another request of the person stays open
    state:
      running.has(`decide|${p.id}`) || answered.has(`prompt|${p.id}`) || (p.kind === 'encounter-confirm' && p.contactId !== undefined && answered.has(`contact|c:${p.contactId}`))
        ? ('in-flight' as const)
        : ('open' as const),
  }
  if (p.kind === 'encounter-confirm' && p.contactId !== undefined) {
    return { ...base, kind: 'encounter-confirm', contactId: p.contactId as ContactId, answers: answeredCard(contacts.get(p.contactId), displayed) }
  }
  if (p.kind === 'shared-connect-confirm') {
    const v = connections.find((x) => x.promptId === p.id)
    if (!v) return null
    // the proposal answers the code of its enactment (E9); the code is the one in front of the person
    // while its link is valid, with the ceremony's clock tolerance: the holder takes a proposal that
    // long, so one it took is asked
    const validUntil = proposalValidUntil(v.link)
    return { ...base, kind: 'connect-confirm', connection: v.id as ConnectionId, name: v.name, answers: now <= validUntil ? { card: v.id as CardRef, validUntil } : null }
  }
  // an invitation into a group, from the contact it came over, with the group's name as the invitation
  // states it (the inviter's statement). One attributed to no relationship has no contact to show
  if (p.kind === 'group-invite' && p.contactId !== undefined) {
    const groupName = typeof p.groupName === 'string' && p.groupName.length > 0 ? p.groupName : null
    return { ...base, kind: 'group-invite', inviterId: p.contactId as ContactId, groupName, candidacyChoice: NO('not-supported') }
  }
  // introductions come with their screens (not in this step)
  return null
}

/** the short form of a member anchor the app shows where a member has no name */
export const memberHandle = (anchor: string): string => anchor.slice(-6)

/** The groups as the port shows them: every member the group's log names, each with the contact this
 *  device knows it as and with the members that invited it. */
function groupsOf(input: ProjectionInput, running: Set<string>, names: ReadonlyMap<string, string | null>): { list: GroupListItem[]; details: Map<string, GroupDetail> } {
  const details = new Map<string, GroupDetail>()
  const list: GroupListItem[] = []
  for (const g of input.groups ?? []) {
    const key: ConversationKey = `g:${g.id}`
    const told = input.provenance?.[g.id]
    const byAnchor = new Map(g.members.map((m) => [m.anchor, m] as const))
    // a contact's own name where this device knows the member as a contact, else the name on its card
    const nameOf = (m: { name?: string; contactId?: string }): string | null => (m.contactId !== undefined ? (names.get(m.contactId) ?? null) : null) ?? m.name ?? null
    const inviter = (anchor: string): GroupInviter => {
      const m = byAnchor.get(anchor)
      return { member: anchor as MemberRef, handle: memberHandle(anchor), self: m?.self ?? false, contactId: (m?.contactId ?? null) as ContactId | null, name: m ? nameOf(m) : null }
    }
    const members: GroupMember[] = g.members.map((m) => ({
      member: m.anchor as MemberRef,
      handle: memberHandle(m.anchor),
      self: m.self,
      contactId: (m.contactId ?? null) as ContactId | null,
      name: nameOf(m),
      invitedBy: told ? (told[m.anchor] ?? []).map(inviter) : null,
    }))
    const self = g.members.find((m) => m.self)
    const member = g.phase === 'member'
    const item: GroupListItem = {
      id: g.id as GroupId,
      name: g.name,
      membership: g.phase,
      // the founder is the one member nobody invited; unknown without the provenance
      role: member && self && told && (told[self.anchor] ?? []).length === 0 ? 'founder' : 'member',
      knownMembers: g.members.length,
      myHandle: self ? memberHandle(self.anchor) : '',
      openAdmissions: g.pending.length,
      awaiting: null,
      conversation: { key, preview: null, unread: 0, firstUnread: null, openDecisions: 0, lastActivityAt: null, muted: false },
    }
    list.push(item)
    details.set(g.id, {
      ...item,
      visibleMembers: members,
      anonymousMembers: 0,
      admissions: g.pending.map((a) => ({
        member: a.member as MemberRef,
        name: a.name ?? null,
        have: a.vouches,
        need: Number(g.vouchThreshold),
        iVouched: false,
        vouch: !member ? NO('not-supported') : running.has(`vouch|g:${g.id}|${a.member}`) ? NO('in-flight') : OK,
      })),
      invitesOut: [],
      listed: g.listed,
      vouchThreshold: Number(g.vouchThreshold),
      actions: {
        invite: member ? OK : NO('not-supported'),
        leave: !member ? NO('not-supported') : running.has(`leaveGroup|g:${g.id}`) ? NO('in-flight') : OK,
        report: NO('not-supported'),
      },
    })
  }
  // accepted, and the inviter has not answered: the library holds no group yet, only the invitation.
  // It stands as a group one is joining, with its name and whom the join waits for, and nothing else
  // one row per group. Where several members invited and all their invitations are accepted, any of
  // them can answer: the join waits for an answer, for nobody in particular
  const waiting = new Map<string, { name: string; inviters: Set<string | null> }>()
  for (const j of input.pendingJoins ?? []) {
    const w = waiting.get(j.group) ?? { name: j.name, inviters: new Set<string | null>() }
    w.inviters.add(j.contactId ?? null)
    waiting.set(j.group, w)
  }
  for (const [group, w] of waiting) {
    if (details.has(group)) continue
    const [only] = w.inviters
    const inviter = w.inviters.size === 1 && only != null ? only : null
    const j = { group, name: w.name }
    const item: GroupListItem = {
      id: j.group as GroupId,
      name: j.name,
      membership: 'joining',
      role: 'member',
      knownMembers: 0,
      myHandle: '',
      openAdmissions: 0,
      awaiting: { contactId: inviter as ContactId | null, name: inviter !== null ? (names.get(inviter) ?? null) : null },
      conversation: { key: `g:${j.group}`, preview: null, unread: 0, firstUnread: null, openDecisions: 0, lastActivityAt: null, muted: false },
    }
    list.push(item)
    details.set(j.group, {
      ...item,
      visibleMembers: [],
      anonymousMembers: 0,
      admissions: [],
      invitesOut: [],
      listed: false,
      vouchThreshold: 1,
      actions: { invite: NO('not-supported'), leave: NO('not-supported'), report: NO('not-supported') },
    })
  }
  list.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))
  return { list, details }
}

/** A decision that is no longer open: what this device decided (its finished intent names the
 *  prompt in `decided`), else unknown (N5: a vanished prompt proves neither choice nor actor). */
function resolutionOf(decision: string, line: LogLine, intents: readonly IntentRecord[]): DecisionResolution {
  if (line.kind === 'decision' && line.resolution) return line.resolution
  for (const r of intents) {
    const v = r.outcome?.ok === true ? (r.outcome.value as { decided?: { prompt: string; choice: 'accept' | 'decline' } } | null) : null
    if (v?.decided?.prompt === decision) return { choice: v.decided.choice, by: 'this-device', at: r.finishedAt ?? r.when, basis: 'own-act' }
  }
  return { choice: 'unknown', by: 'unknown', at: line.at, basis: 'observed' }
}

function preview(items: readonly ConversationItem[], decisions: ReadonlyMap<string, Decision>, names: ReadonlyMap<string, string | null>): ConversationPreview | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (!item || item.kind === 'day') continue
    if (item.kind === 'message') return { kind: 'message', authorLabel: item.author, text: item.text, at: item.at }
    // the same values the line has in the conversation: whom it is about, and what it carries (a group)
    if (item.kind === 'system') return { kind: 'system', authorLabel: null, text: '', i18n: { key: item.system, values: { name: item.subject ? (names.get(item.subject) ?? '') : '', ...item.values } }, at: item.at }
    const d = decisions.get(item.decision)
    if (d && item.resolution === null && d.kind === 'encounter-confirm') {
      return { kind: 'decision', authorLabel: null, text: '', i18n: { key: d.kind, values: { name: names.get(d.contactId) ?? '' } }, at: item.at }
    }
  }
  return null
}

/** when this device saw the block (its system line), else 0 */
function blockedSince(lines: readonly LogLine[], contactId: string): number {
  let at = 0
  for (const l of lines) if (l.kind === 'system' && l.system === 'blocked' && l.key === `c:${contactId}` && l.at > at) at = l.at
  return at
}

function authorOf(l: MessageLine, names: ReadonlyMap<string, string | null>) {
  return l.dir === 'out' ? ({ kind: 'self' } as const) : ({ kind: 'contact', contactId: l.contactId as ContactId, name: names.get(l.contactId) ?? null } as const)
}

function messageItem(l: MessageLine, byMid: ReadonlyMap<string, MessageLine>, names: ReadonlyMap<string, string | null>, relOf: (l: LogLine) => string): MessageItem {
  // replyTo names a mid of this relationship (Message Tasks 3.2); shown only when the app holds an
  // earlier message with it in this relationship, otherwise the reference is dropped. A conversation
  // joined from two contacts holds two relationships: a mid is looked up in the line's own
  const ref = l.replyTo !== null ? byMid.get(`${relOf(l)}|${l.replyTo}`) : undefined
  // a mid is random, not causal: any other message of this relationship that the app holds counts,
  // whatever order the display gives them within a second (review 421 R2-5)
  const replyTo = ref && ref !== l ? { id: ref.id as MessageId, author: authorOf(ref, names), text: ref.text } : undefined
  return {
    kind: 'message',
    id: l.id as MessageId,
    author: authorOf(l, names),
    text: l.text,
    at: l.at,
    origin: l.dir === 'out' ? 'this-device' : 'received',
    sentAt: l.sentAt,
    receivedAt: l.receivedAt,
    delivery: l.dir === 'out' ? (l.held ? { phase: 'held', reason: l.held } : (l.status ?? { phase: 'submitted' })) : null,
    signed: l.dir === 'in',
    selectableForReport: l.dir === 'in',
    ...(replyTo ? { replyTo } : {}),
  }
}

/** A blocked contact's profile and trust statements are processed, never shown (Message Tasks 6230,
 *  `profile/0.1`, `anchor-mapping/0.3`): the name, image and trust received are those booked before the
 *  block, none if the contact was never booked unblocked (review 422 R1-1, R3-3). Its star (`star/0.2`)
 *  likewise: no contacts in common while the block holds (review 505). */
function shownProfile(c: ContactView, shown: LedgerContact | undefined): ContactView {
  if (!c.blocked) return c
  const name = shown?.name ?? undefined
  const image = shown?.image ?? undefined
  const rest: ContactView = { ...c }
  delete rest.displayName
  delete rest.profile
  delete rest.sharedContacts
  rest.trust = { ...c.trust, received: shown?.received ?? false }
  // the person's own name stays first, also for a blocked contact
  const shownName = c.petname ?? name
  return { ...rest, ...(shownName !== undefined ? { displayName: shownName } : {}), ...(image !== undefined ? { profile: { revision: '0', image } } : {}) }
}

/** The name a contact of a connection ceremony stated in its code or its proposal, while no profile
 *  came: the self-declared name, as a card's `name` is for an encounter's contact (the library keeps it
 *  in the enactment, not on the entry). */
function namedByCeremony(c: ContactView, connections: readonly SharedConnectView[]): ContactView {
  if (c.displayName !== undefined || c.blocked || c.sharedConnect === undefined) return c
  const name = connections.find((v) => v.id === c.sharedConnect?.enactmentId)?.name
  return name ? { ...c, displayName: name } : c
}

/** The input with every contact id it names read as the entry it stands for now (`entryIds`). */
function byEntry(raw: ProjectionInput, entry: Entries): ProjectionInput {
  // no alias: nothing to read differently, every record stays the one the app holds
  if (entry.none) return raw
  const key = <K extends string>(k: K): K => entryKey(entry, k)
  // a line's conversation, a message's sender and the contact a system line is about
  const line = (l: LogLine): LogLine => {
    const k = key(l.key)
    if (l.kind === 'message') return k === l.key && entry(l.contactId) === l.contactId ? l : { ...l, key: k, contactId: entry(l.contactId) }
    if (l.kind === 'system' && l.subject !== undefined && entry(l.subject) !== l.subject) return { ...l, key: k, subject: entry(l.subject) }
    return k === l.key ? l : { ...l, key: k }
  }
  const intent = (r: IntentRecord): IntentRecord => {
    const contactId = r.input && typeof r.input.contactId === 'string' ? r.input.contactId : null
    if (key(r.target) === r.target && (contactId === null || entry(contactId) === contactId)) return r
    return { ...r, target: key(r.target), ...(r.input && contactId !== null ? { input: { ...r.input, contactId: entry(contactId) } } : {}) }
  }
  return {
    ...raw,
    lines: raw.lines.map(line),
    intents: raw.intents.map(intent),
  }
}

/** The maps read by a contact id, extended by every alias to the entry's value. */
function withAliases<V>(map: Map<string, V>, contacts: readonly ContactView[], at: (id: string) => string = (id) => id): void {
  for (const c of contacts) {
    const v = map.get(at(c.id))
    if (v !== undefined) for (const a of c.aliases) if (a !== c.id && !map.has(at(a))) map.set(at(a), v)
  }
}

export function project(raw0: ProjectionInput): ReadModels {
  const entry = entryIds(raw0.contacts)
  const raw = byEntry(raw0, entry)
  // the relationship a line came over: the contact it was filed under, before it is read as its entry
  const filed = entry.none ? null : new Map(raw0.lines.map((l) => [l.id, l.key] as const))
  const relOf = (l: LogLine): string => filed?.get(l.id) ?? l.key
  const input: ProjectionInput = { ...raw, contacts: raw.contacts.map((c) => namedByCeremony(shownProfile(c, raw.shown[c.id]), raw.connections ?? [])) }
  const running = runningTargets(input.intents)
  const answered = answering(raw0.intents)
  const decisions: Decision[] = []
  const byId = new Map(input.contacts.map((c) => [c.id, c] as const))
  for (const p of input.prompts) {
    const d = decisionOf(p, running, answered, byId, input.displayed, input.connections ?? [], input.now)
    if (d) decisions.push(d)
  }
  const decisionById = new Map<string, Decision>(decisions.map((d) => [d.id, d]))
  const names = new Map<string, string | null>(input.contacts.map((c) => [c.id, c.displayName ?? null]))

  // own messages still being committed come from the journal (§2.7 "laufender Zustand")
  const lines: LogLine[] = [...input.lines]
  const have = new Set(lines.map((l) => l.id))
  for (const r of input.intents) {
    if (r.command !== 'send' || !(r.state === 'journaled' || r.state === 'running' || r.state === 'outcome-unknown') || !r.input) continue
    const id = `msg:out:${String(r.input.draftKey)}`
    if (have.has(id)) continue
    lines.push({
      kind: 'message', id, key: `c:${String(r.input.contactId)}`, at: r.when, dir: 'out', contactId: String(r.input.contactId), text: String(r.input.text),
      mid: null, replyTo: null, sentAt: r.when, receivedAt: null, digest: null, draftKey: String(r.input.draftKey), held: null,
      // an open outcome is repeated on its own with the same act (20.10.): the user sees it sending
      status: { phase: 'committing' },
    })
  }

  // conversation lines per key, chronological, day dividers inserted
  const byKey = new Map<ConversationKey, LogLine[]>()
  for (const l of lines) {
    const list = byKey.get(l.key) ?? []
    list.push(l)
    byKey.set(l.key, list)
  }
  const contactById = new Map(input.contacts.map((c) => [c.id, c] as const))
  const conversations = new Map<ConversationKey, Conversation>()
  const reportable = new Map<string, readonly MessageItem[]>()
  const summaries = new Map<ConversationKey, ConversationSummary>()
  // messages of departed relationships stay in the history but in no conversation
  const keys = new Set<ConversationKey>([...input.contacts.map((c) => `c:${c.id}` as const), ...[...byKey.keys()].filter((k) => k !== `c:${DEPARTED}`)])
  for (const key of keys) {
    // chronological (messages by display time, then mid, Message Tasks 4430); at the same instant the
    // system line (what happened) before the decision it opened, and both before messages
    const sorted = [...(byKey.get(key) ?? [])].sort((a, b) => compareOrder(orderKey(a), orderKey(b)))
    const contactId = key.startsWith('c:') ? key.slice(2) : null
    const contact = contactId !== null ? contactById.get(contactId) : undefined
    // blocked: nothing of the contact's content is shown (Message Tasks 6230)
    const visible = contact?.blocked ? sorted.filter((l) => l.kind !== 'message' || l.dir === 'out') : sorted
    const byMid = new Map<string, MessageLine>()
    for (const l of visible) if (l.kind === 'message' && l.mid !== null) byMid.set(`${relOf(l)}|${l.mid}`, l)
    // the report selection alone reads the hidden messages: reporting after a silent block (paper §6, Anton 21.10.)
    if (contactId !== null && contact) {
      const all = new Map<string, MessageLine>()
      for (const l of sorted) if (l.kind === 'message' && l.mid !== null) all.set(`${relOf(l)}|${l.mid}`, l)
      reportable.set(contactId, sorted.filter((l): l is MessageLine => l.kind === 'message').map((l) => messageItem(l, all, names, relOf)))
    }
    // a line is read by the mark of the conversation it was filed under: a mark set in one contact's
    // conversation before it was joined says nothing of the other's lines (session.markRead sets every
    // key of the person once the joined conversation is read)
    const markOf = (l: LogLine) => input.reads[relOf(l)]
    const items: ConversationItem[] = []
    let day: string | null = null
    let openDecisions = 0
    let unread = 0
    let firstUnread: string | null = null
    for (const l of visible) {
      const d = localDay(l.at, input.timeZone)
      if (d !== day) {
        day = d
        items.push({ kind: 'day', id: `day:${d}`, day: d })
      }
      if (l.kind === 'system') {
        // an invitation names its group where the device still holds the group's name
        const group = l.group !== undefined ? input.groups?.find((g) => g.id === l.group)?.name : undefined
        const system = l.system === 'invited' && group ? 'invitedInto' : l.system
        items.push({ kind: 'system', id: l.id, system, at: l.at, basis: l.basis, ...(l.subject ? { subject: l.subject as ContactId } : {}), ...(group && system === 'invitedInto' ? { values: { group } } : {}) })
      } else if (l.kind === 'decision') {
        const open = decisionById.has(l.decision)
        if (open) openDecisions++
        items.push({ kind: 'decision', id: l.id, decision: l.decision as DecisionId, ...(l.of ? { of: l.of } : {}), // the group's name is the inviter's text: none of a blocked contact's content is shown (6230)
        ...(l.groupName && !contact?.blocked ? { groupName: l.groupName } : {}), at: l.at, resolution: open ? null : resolutionOf(l.decision, l, input.intents) })
      } else {
        items.push(messageItem(l, byMid, names, relOf))
        const mark = markOf(l)
        if (l.dir === 'in' && (!mark || compareOrder(orderKey(l), mark) > 0)) {
          unread++
          firstUnread ??= l.id
        }
      }
    }
    conversations.set(key, {
      key,
      title: contact ? (contact.displayName ?? null) : null,
      items,
      hasEarlier: false,
      composer: !contact ? NO('not-supported') : contact.blocked ? NO('blocked') : OK,
    })
    const last = visible.at(-1)
    summaries.set(key, { key, preview: preview(items, decisionById, names), unread, firstUnread, openDecisions, lastActivityAt: last ? last.at : null, muted: false })
  }

  const contactDetails = new Map<string, ContactDetail>()
  const connections = input.connections ?? []
  // the end of the connection ceremony that opened a contact, by that contact's own id (an entry's by the
  // ceremony it names, a joined contact's by the ceremony that names it): one pass over each
  const ceremonyById = new Map(connections.map((v) => [v.id, v] as const))
  const endOf = new Map<string, number>()
  for (const v of connections) if (v.contactId !== null && v.closedAt !== null && entry(v.contactId) !== v.contactId) endOf.set(v.contactId, v.closedAt)
  for (const c of input.contacts) {
    const at = c.sharedConnect ? ceremonyById.get(c.sharedConnect.enactmentId)?.closedAt : undefined
    if (typeof at === 'number') endOf.set(c.id, at)
  }
  // when each person's "met again" lines were written (the join of a second meeting, ingest)
  const remetAt = new Map<string, Set<number>>()
  for (const l of lines) {
    if (l.kind !== 'system' || l.system !== 'remet') continue
    const at = remetAt.get(l.key) ?? new Set<number>()
    at.add(l.at)
    remetAt.set(l.key, at)
  }
  const contacts: ContactListItem[] = input.contacts.map((c) => {
    const key: ConversationKey = `c:${c.id}`
    // a contact from a connection ceremony over a link, not in person: its class is 'link' (no trust)
    const link = c.sharedConnect !== undefined && !c.sharedConnect.met
    const summary = {
      id: c.id as ContactId,
      name: c.displayName ?? null,
      image: c.profile?.image ?? null,
      verification: link ? ('link' as const) : c.provenance === 'introduced' && c.verification === 'met' ? ('introduced' as const) : c.verification,
      trust: { ...c.trust },
      blocked: c.blocked,
      channel: true,
      aliases: c.aliases.map((a) => a as ContactId),
    }
    const counterRunning = running.has(`counterVerify|${key}`)
    // the counter-step (#479): offered while the displayer's record is open and inside its issuance
    // window (RLTP-ENC-5530), whether the scanner's credential arrived (incoming) or the sent card was
    // captured first (met, RLTP-ENC-5770); past the window the library would refuse (stale-issuance).
    // A cache written before the window was kept falls back to the edge alone.
    const win = input.encounters.counter?.[c.id]
    const counterVerify: Availability =
      c.verification === 'outgoing' || c.verification === 'mutual' ? NO('already-done')
      : counterRunning ? NO('in-flight')
      : win ? (input.now <= win.until ? OK : NO('window-closed'))
      : c.verification === 'incoming' ? OK
      : NO('already-done')
    const actions: ContactActions = {
      counterVerify,
      verifyAgain: OK,
      // trust toward a blocked contact stays as it is (the block pauses; paper §7.1)
      // no trust toward a contact connected over a link until the two scan each other (A3)
      giveTrust: c.blocked ? NO('blocked') : link ? NO('not-verified') : c.trust.given ? NO('already-done') : running.has(`giveTrust|${key}`) ? NO('in-flight') : OK,
      withdrawTrust: c.blocked ? NO('blocked') : !c.trust.given ? NO('already-done') : running.has(`withdrawTrust|${key}`) ? NO('in-flight') : OK,
      pause: c.blocked ? NO('blocked') : OK,
      invite: NO('not-supported'),
      introduce: NO('later'),
      // also after a silent block: the selection shows the hidden messages (paper §6, Anton 21.10.)
      report: OK,
      block: c.blocked ? NO('already-done') : running.has(`block|${key}`) ? NO('in-flight') : OK,
      unblock: !c.blocked ? NO('already-done') : running.has(`unblock|${key}`) ? NO('in-flight') : OK,
      remove: NO('not-supported'),
      rename: OK,
    }
    // the meetings of the person: of the entry and of every contact joined into it, one each. A contact a
    // connection ceremony opened met at the ceremony's end (a ceremony has no encounter record); any other at
    // its encounter record. The first meeting stays the first, the last is the newest.
    // Without a joined contact: the record first, else the ceremony's end.
    const firsts: number[] = []
    const lasts: number[] = []
    const joined = c.aliases.length > 0
    for (const id of [c.id, ...c.aliases]) {
      const m = input.encounters.met[id]
      const end = endOf.get(id)
      if (joined && end !== undefined) {
        // a record under a ceremony's contact was written at a join, not at a meeting (older versions booked
        // the chaining as one): the ceremony's end is the meeting
        firsts.push(end)
        lasts.push(end)
      } else if (m) {
        firsts.push(m.metAt)
        // a last meeting at the time of a "met again" line of the person is that older booking of the join
        lasts.push(joined && remetAt.get(`c:${c.id}`)?.has(m.lastMetAt) ? m.metAt : m.lastMetAt)
      } else if (end !== undefined) {
        firsts.push(end)
        lasts.push(end)
      }
    }
    const cls = (k: TrustClass) => ({ setting: c.classes[k]?.setting ?? 'default', on: c.classes[k]?.on ?? false }) as const
    contactDetails.set(c.id, {
      ...summary,
      classes: { anchorMapping: cls('anchorMapping'), profile: cls('profile'), star: cls('star'), groupStar: cls('groupStar'), sealedGroupStar: cls('sealedGroupStar') },
      introducedBy: (c.via ?? null) as ContactId | null,
      metAt: firsts.length > 0 ? Math.min(...firsts) : null,
      lastMetAt: lasts.length > 0 ? Math.max(...lasts) : null,
      // the contact's group star tested against this holder's groups (lib sharedGroups): the contact says
      // it is in them, which member of the group it is the star does not say; nothing of a blocked contact
      sharedGroups: c.blocked || c.sharedGroups === undefined ? null : (c.sharedGroups as readonly string[] as readonly GroupId[]),
      // the contact's star tested against the anchors this holder holds (lib sharedContacts, entry ids)
      sharedContacts: c.sharedContacts === undefined ? null : c.sharedContacts.map((id) => ({ id: id as ContactId, name: names.get(id) ?? null })),
      ownName: c.petname ?? null,
      // a blocked contact's profile is the one booked before the block (shownProfile)
      profileName: c.blocked ? null : (c.profileName ?? null),
      actions,
    })
    const conversation = summaries.get(key) ?? { key, preview: null, unread: 0, firstUnread: null, openDecisions: 0, lastActivityAt: null, muted: false }
    return { ...summary, conversation }
  })
  // contacts of other apps: a complete connection ceremony whose counterpart gave no card (Keyring,
  // Consensual) opens no contact in the core; its credential is held in the ceremony. Listed by the
  // ceremony, with its class, without a conversation and without trust (no channel yet)
  const NONE: Availability = NO('not-supported')
  for (const v of connections) {
    if (v.status !== 'complete' || v.contactId !== null) continue
    const id = foreignContactId(v.id)
    const summary = {
      id,
      name: v.petname ?? v.name,
      image: null,
      verification: v.met ? ('mutual' as const) : ('link' as const),
      trust: { given: false, received: false, paused: false, pending: false },
      blocked: false,
      channel: false,
      aliases: [],
    }
    const off = { setting: 'default' as const, on: false }
    contactDetails.set(id, {
      ...summary,
      classes: { anchorMapping: off, profile: off, star: off, groupStar: off, sealedGroupStar: off },
      introducedBy: null,
      metAt: v.closedAt,
      lastMetAt: v.closedAt,
      sharedGroups: null,
      sharedContacts: null,
      ownName: v.petname ?? null,
      profileName: null,
      actions: { counterVerify: NONE, verifyAgain: OK, giveTrust: v.met ? NONE : NO('not-verified'), withdrawTrust: NONE, pause: NONE, invite: NONE, introduce: NONE, report: NONE, block: NONE, unblock: NONE, remove: NONE, rename: OK },
    })
    contacts.push({ ...summary, conversation: { key: `c:${id}`, preview: null, unread: 0, firstUnread: null, openDecisions: 0, lastActivityAt: v.closedAt, muted: false } })
  }
  contacts.sort((a, b) => (b.conversation.lastActivityAt ?? 0) - (a.conversation.lastActivityAt ?? 0) || (a.name ?? '').localeCompare(b.name ?? '') || (a.id < b.id ? -1 : 1))

  // open intents only; a showCard (policy discard) is never shown: a new card needs a new gesture
  const intents: IntentView[] = input.intents
    .filter((r): r is IntentRecord & { state: Exclude<IntentRecord['state'], 'done'> } => isOpen(r) && r.policy !== 'discard')
    .map((r) => ({
      actId: r.actId,
      command: r.command,
      target: r.target,
      state: r.state,
      since: r.createdAt,
      retry: r.policy === 'replay' && (r.state === 'outcome-unknown' || r.state === 'partial') ? OK : NO('not-supported'),
      ...(r.state === 'needs-confirmation' && r.preview ? { confirm: { kind: 'card' as const, preview: r.preview } } : {}),
    }))

  // an alias reads as its entry: its conversation, its details, its reportable messages
  withAliases(conversations as Map<string, Conversation>, input.contacts, (id) => `c:${id}`)
  withAliases(contactDetails, input.contacts)
  withAliases(reportable as Map<string, readonly MessageItem[]>, input.contacts)
  const groups = groupsOf(input, running, names)
  return {
    revision: input.revision,
    contacts,
    contactDetails,
    groups: groups.list,
    groupDetails: groups.details,
    conversations,
    reportable,
    decisions,
    connections: connections.map((v) => connectionOf(v, input.relayed?.[v.id] ?? null, entry)),
    profile: { name: input.profile.name ?? null, image: input.profile.image ?? null, anchorShort: input.anchorShort, pending: false },
    standing: {
      trustYou: input.contacts.filter((c) => c.trust.received).length,
      youTrust: input.contacts.filter((c) => c.trust.given).length,
      mutuallyVerified: input.contacts.filter((c) => c.verification === 'mutual').length,
      groups: (input.groups ?? []).filter((g) => g.phase === 'member').length,
    },
    visibility: input.contacts.filter((c) => c.trust.given).map((c) => ({ contactId: c.id as ContactId, name: c.displayName ?? null, paused: c.trust.paused })),
    blocked: input.contacts
      .filter((c) => c.blocked)
      .map((c) => ({ target: { kind: 'contact' as const, contactId: c.id as ContactId }, label: c.displayName ?? '', since: blockedSince(input.lines, c.id) })),
    intents,
  }
}

// Ingest (architecture §3.1 "Übernahme", N1, N4): pure derivation of what app-db keeps from one
// sync step: the events taken over since the last one and the views of the new snapshot. The session
// writes the result together with the applied mark in one app-db transaction.

import type { ContactView, DeliveryItemView, HolderEvent, InboxMessageView, PromptView } from '@real-life/trust-protocol'
import { CHALLENGE_MAX_AGE } from '@real-life/trust-protocol'
import type { ConversationKey, DeliveryState, SystemKind } from '../../port'
import type { EncounterCache, Ledger, LogLine, MessageLine } from './app-data'
import { encodeCardLink } from './card-link'
import { entryIds } from './entries'

/** A contact a connection ceremony (shared-connect) opened has no encounter record: the library reads
 *  its edge from the anchor mappings. For the app the complete ceremony in which both sides read the
 *  code in one place is the mutual verification (both credentials are exchanged and receipted), so
 *  the view says `mutual` there; one over a link keeps the library's value until its own class
 *  comes with the contact book. Applied once, where the session reads the views. */
export function connectedContact(c: ContactView): ContactView {
  return c.sharedConnect?.met === true && c.verification !== 'mutual' ? { ...c, verification: 'mutual' } : c
}

export interface IngestInput {
  readonly commitSeq: string
  readonly now: number
  readonly events: readonly HolderEvent[]
  readonly contacts: readonly ContactView[]
  readonly prompts: readonly PromptView[]
  readonly encounters: EncounterCache
  readonly ledger: Ledger
  /** the inbox of the snapshot (Message Tasks 4.5) */
  readonly inbox: readonly InboxMessageView[]
  /** own sent messages whose status is not final, with their sender status in the snapshot */
  readonly statuses: readonly { readonly line: MessageLine; readonly items: readonly DeliveryItemView[] }[]
  /** own messages the app holds unsent as not-ready (Message Tasks 5.1) */
  readonly waiting: readonly MessageLine[]
}

export interface IngestOutput {
  readonly encounters: EncounterCache
  readonly ledger: Ledger
  readonly lines: readonly LogLine[]
  /** inbox ids to hand back with takeMessages once the lines are written (the app took them over) */
  readonly take: readonly string[]
}

/** The sender status of one own document (Delivery §6.1) as the port's DeliveryState. */
export function deliveryOf(items: readonly DeliveryItemView[]): DeliveryState | null {
  const it = items[0]
  if (!it) return null
  if (it.awaiting) return { phase: 'queued', reason: it.awaiting === 'offline' ? 'offline' : it.awaiting === 'transport-unreachable' ? 'transport-unreachable' : 'carrier-retry' }
  switch (it.status) {
    case 'submitted':
      return { phase: 'submitted' }
    case 'accepted':
      // a next step of the recipient (Delivery RLTP-DEL-6140): arrived, open there
      return it.held === true ? { phase: 'accepted', held: true } : { phase: 'accepted' }
    case 'delivered':
      return { phase: 'delivered', late: it.late === true }
    case 'failed': {
      const reason = it.reason === 'unroutable' ? 'unroutable' : it.reason === 'oversize' ? 'oversize' : it.reason === 'rejected-by-receiver' ? 'rejected' : 'expired'
      // a failed document is never sent again by the core (no controlled retry in the library, §2.7 N11)
      const code = reason === 'rejected' && it.code !== undefined ? { code: it.code } : {}
      return { phase: 'failed', reason, ...code, retry: { ok: false, reason: 'not-supported' } }
    }
    default:
      return { phase: 'submitted' }
  }
}

/** Whether an own message's status can still change (failed can turn into delivered on a late ack; held
 *  ends only by a late ack or a refusal). */
export const statusFinal = (s: DeliveryState | null): boolean => s?.phase === 'delivered'

const DAY = 86_400_000
/** the conversation key of messages whose relationship departed: kept, shown in no conversation */
export const DEPARTED = '-departed'

/** What the encounter cache learns from events (own acts and taken-over commits alike); pure and
 *  idempotent, so an own act can apply its events in the transaction that finishes its intent
 *  (§3.4 step 4, N4) and the next sync can apply them again without harm. */
export function applyEncounterEvents(
  cache: EncounterCache,
  events: readonly HolderEvent[],
  now: number,
  captured?: { anchor: string },
): Required<EncounterCache> & { recorded: Set<string>; chained: Set<string> } {
  const own: Record<string, EncounterCache['own'][string]> = { ...cache.own }
  const sent: Record<string, EncounterCache['sent'][string]> = { ...cache.sent }
  const met: Record<string, EncounterCache['met'][string]> = { ...cache.met }
  const capturedBy: Record<string, string> = { ...(cache.capturedBy ?? {}) }
  const recorded = new Set<string>()
  const chained = new Set<string>()
  for (const e of events) {
    switch (e.type) {
      case 'encounter.shown': {
        const ch = (e.card as { challenge?: { issuedAt?: unknown } }).challenge
        const issuedAt = typeof ch?.issuedAt === 'string' ? Date.parse(ch.issuedAt) : now
        own[e.challenge] = { qr: encodeCardLink(e.card), issuedAt, expiresAt: issuedAt + CHALLENGE_MAX_AGE }
        break
      }
      case 'encounter.scanned':
        // with the place of its scan in the library's commits: the event's own, the same however often it
        // is processed (an act's finish and the sync both do)
        sent[e.contactId] = { qr: encodeCardLink(e.card), seq: e.commitSeq }
        break
      case 'encounter.recorded': {
        recorded.add(e.contactId)
        const m = met[e.contactId]
        met[e.contactId] = { metAt: m?.metAt ?? now, lastMetAt: now }
        break
      }
      case 'contact.chained': {
        // a chaining is no meeting: the meetings are the records of the contacts joined (read through the
        // entry's aliases, projection) and the ends of their ceremonies
        chained.add(e.contactId)
        break
      }
      default:
        break
    }
  }
  // an optical capture records which sent card made which contact (a second capture of the same card
  // reports nothing new; this maps it back, N9)
  const rec = events.find((e) => e.type === 'encounter.recorded')
  if (captured && rec && rec.type === 'encounter.recorded') capturedBy[captured.anchor] = rec.contactId
  return { own, sent, met, capturedBy, counter: { ...(cache.counter ?? {}) }, recorded, chained }
}

/** The one reading of "a block ends the wait" (Message Tasks 5.1, 6): of `lines`, the own messages the app
 *  holds unsent as not-ready (never sent: no digest) for a contact `of` names, held as blocked from then
 *  on. A message held as blocked is never sent on its own, also not after an unblock. Used where the app
 *  takes a block over (ingest) and where it takes a block gesture (the gesture's journal, session.ts) */
export function heldByBlock(lines: Iterable<unknown>, of: (contactId: string) => boolean): MessageLine[] {
  const out: MessageLine[] = []
  for (const v of lines) {
    const l = v as LogLine
    if (l.kind === 'message' && l.dir === 'out' && l.held === 'not-ready' && l.digest === null && of(l.contactId)) out.push({ ...l, held: 'blocked', status: { phase: 'held', reason: 'blocked' } })
  }
  return out
}

export function ingest(input: IngestInput): IngestOutput {
  const { now, events, commitSeq } = input
  const applied = applyEncounterEvents(input.encounters, events, now)
  const own: Record<string, EncounterCache['own'][string]> = { ...applied.own }
  const sent: Record<string, EncounterCache['sent'][string]> = { ...applied.sent }
  const met = applied.met
  const { recorded, chained } = applied
  // the counter-step window per contact (#479): every open encounter-confirm prompt names the end of
  // its record's issuance window; kept once seen, so a declined prompt leaves the window known. An
  // ended window stays known as long as the contact exists: "known closed" must never turn back into
  // "unknown", which the projection reads as the edge alone and offers again (review 495). The entry
  // goes with the own credential (outgoing, mutual) or with the contact.
  const counter: Record<string, { until: number }> = { ...(input.encounters.counter ?? {}) }
  for (const p of input.prompts) {
    // the window that ends later holds: an open request of an earlier record never shortens the window a
    // later record of the person left (two meetings, their contacts joined)
    if (p.kind === 'encounter-confirm' && p.contactId !== undefined && p.expiresAt !== undefined && p.expiresAt > (counter[p.contactId]?.until ?? -Infinity)) counter[p.contactId] = { until: p.expiresAt }
  }
  const present = new Set(input.contacts.map((c) => c.id))
  // the window kept for a contact that was joined into another is the entry's from then on, the one that
  // ends later holding. (A sent card stays under the contact it was made for: which of several is the
  // person's is read when it is asked for, session.sentCard)
  for (const c of input.contacts) {
    for (const a of c.aliases) {
      const w = counter[a]
      if (w && w.until > (counter[c.id]?.until ?? -Infinity)) counter[c.id] = w
      delete counter[a]
    }
  }
  for (const c of input.contacts) if (c.verification === 'outgoing' || c.verification === 'mutual') delete counter[c.id]
  for (const k of Object.keys(counter)) if (!present.has(k)) delete counter[k]
  const lines: LogLine[] = []
  const line = (contactId: string, system: SystemKind, basis: 'event' | 'observed', at = now): void => {
    const key: ConversationKey = `c:${contactId}`
    lines.push({ kind: 'system', id: `sys:${contactId}:${commitSeq}:${system}`, key, at, system, basis })
  }

  // own cards are kept a day past their expiry, then dropped
  for (const [k, v] of Object.entries(own)) if (v.expiresAt + DAY < now) delete own[k]

  const ledgerContacts = { ...input.ledger.contacts }
  for (const c of input.contacts) {
    const before = ledgerContacts[c.id]
    // the profile shown: frozen while blocked (6230); a contact first booked blocked shows none
    const shown = !c.blocked
      // the contact's name apart from the person's own name for it (which stays live over a block, and may be
      // cleared while it holds): its profile's, else the card's or the introduction's
      ? { name: c.profileName ?? c.statedName ?? null, image: c.profile?.image ?? null }
      : before && 'name' in before
        ? { name: before.name ?? null, image: before.image ?? null }
        : { name: null, image: null }
    // trust received is the contact's statement (anchor-mapping, 6230 "process, do not show"): frozen
    // while blocked like the profile, so no line, preview or count tells of it (review 422 R3-3)
    const received = !c.blocked ? c.trust.received : before ? before.received : false
    const after = { verification: c.verification, given: c.trust.given, received, blocked: c.blocked, ...shown }
    if (!before) {
      const first: SystemKind | null = c.verification === 'mutual' ? 'mutual' : c.verification === 'outgoing' ? 'outgoing' : c.verification === 'incoming' ? 'incoming' : null
      if (first) line(c.id, first, recorded.has(c.id) ? 'event' : 'observed', met[c.id]?.metAt ?? now)
    } else {
      if (chained.has(c.id)) line(c.id, 'remet', 'event')
      if (before.verification !== 'mutual' && c.verification === 'mutual') line(c.id, 'nowMutual', 'observed')
      if (!before.given && after.given) line(c.id, 'trustOut', 'observed')
      if (before.given && !after.given) line(c.id, 'trustWithdrawn', 'observed')
      if (!before.received && after.received) line(c.id, 'trustIn', 'observed')
      if (!before.blocked && after.blocked) line(c.id, 'blocked', 'observed')
      if (before.blocked && !after.blocked) line(c.id, 'unblocked', 'observed')
    }
    // mutual: no way back is needed any more, under any id of the person
    if (c.verification === 'mutual') for (const id of [c.id, ...c.aliases]) delete sent[id]
    ledgerContacts[c.id] = after
  }

  const ledgerPrompts = { ...input.ledger.prompts }
  for (const p of input.prompts) {
    const booked = ledgerPrompts[p.id]
    // a group invitation booked by an app without groups got no card: it gets it now, while it is open
    // (an open prompt's card carries no resolution yet, so writing it again loses nothing)
    if (booked && (booked.carded || p.kind !== 'group-invite')) continue
    const of = p.kind === 'encounter-confirm' || p.kind === 'group-invite' ? p.kind : null
    const card = of !== null && p.contactId !== undefined
    ledgerPrompts[p.id] = { contactId: p.contactId ?? null, kind: p.kind, openedAt: p.openedAt, ...(card ? { carded: true as const } : {}) }
    // an invitation into a group is answered in the conversation with the contact it came over
    if (of !== null && p.contactId !== undefined) {
      lines.push({ kind: 'decision', id: `dec:${p.id}`, key: `c:${p.contactId}`, at: p.openedAt, decision: p.id, of, ...(p.kind === 'group-invite' && typeof p.groupName === 'string' && p.groupName.length > 0 ? { groupName: p.groupName } : {}) })
    }
  }

  // inbox take-over (4420): every accepted entry goes into the history before it is taken, also one
  // whose relationship is blocked now (accepted before the block; the projection hides it while the
  // block holds, 6230) and one whose relationship departed (kept, shown nowhere) (review 421 R1-3)
  const take: string[] = []
  for (const m of input.inbox) {
    take.push(m.id)
    lines.push({
      kind: 'message',
      id: `msg:in:${m.id}`,
      key: `c:${m.contactId ?? DEPARTED}`,
      at: m.displayAt,
      dir: 'in',
      contactId: m.contactId ?? DEPARTED,
      text: m.text,
      mid: m.mid,
      replyTo: m.replyTo ?? null,
      sentAt: m.sentAt,
      receivedAt: m.receivedAt,
      digest: null,
      draftKey: null,
      held: null,
      status: null,
    })
  }
  for (const { line, items } of input.statuses) {
    const status = deliveryOf(items)
    // the sender time the core put on the document: its submission, in whole seconds (Message Tasks
    // 3030); the act's own time can be earlier than the core's monotone time (review 421 R1-5)
    const submitted = items[0]?.submittedAt
    const sentAt = submitted ? Math.floor(submitted / 1000) * 1000 : line.sentAt
    if ((status && JSON.stringify(status) !== JSON.stringify(line.status)) || sentAt !== line.sentAt) lines.push({ ...line, status: status ?? line.status, sentAt, at: sentAt })
  }

  // A block ends the wait: a message held as not-ready for a person who is blocked now, or was blocked by a
  // commit taken over here, is held as blocked from then on and never sent on its own, also not after an
  // unblock. The commit counts too, so a block and an unblock between two syncs end the wait as well
  const entry = entryIds(input.contacts)
  const blocked = new Set(input.contacts.filter((c) => c.blocked).map((c) => c.id))
  for (const e of events) if (e.type === 'contact.blocked' && e.blocked) blocked.add(entry(e.contactId))
  lines.push(...heldByBlock(input.waiting, (contactId) => blocked.has(entry(contactId))))

  return { encounters: { own, sent, met, capturedBy: applied.capturedBy, counter }, ledger: { contacts: ledgerContacts, prompts: ledgerPrompts }, lines, take }
}

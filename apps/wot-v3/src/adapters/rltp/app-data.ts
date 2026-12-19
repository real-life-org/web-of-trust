// What the adapter keeps in app-db beside the library (architecture §2.9): values the library holds
// only in events or not in a view. Plain JSON; sealed by app-db.

import type { ConversationKey, DecisionResolution, DeliveryState, SystemItem, SystemKind } from '../../port'

/** Encounter cache (§2.9 rows "eigene QR-Karte", "gesendete Karte", metAt/lastMetAt). */
export interface EncounterCache {
  /** own displayed cards by challenge value */
  readonly own: Readonly<Record<string, { readonly qr: string; readonly issuedAt: number; readonly expiresAt: number }>>
  /** sent cards per contact until mutual (the optical return path). `seq`: where the card's scan stands in
   *  the library's order of commits (its event's commitSeq, a decimal; greater: later). It belongs to the
   *  scan, so processing the same event again changes nothing. A card kept by a version before it has none */
  readonly sent: Readonly<Record<string, { readonly qr: string; readonly seq?: string }>>
  /** first and last encounter per contact, from encounter.recorded (a contact joined into another keeps its own; the projection reads them through the entry's aliases) */
  readonly met: Readonly<Record<string, { readonly metAt: number; readonly lastMetAt: number }>>
  /** sent card anchor → contact, from own optical captures (a repeated capture reports no contact, N9) */
  readonly capturedBy?: Readonly<Record<string, string>>
  /** per contact the displayer's open record: the end of its issuance window (RLTP-ENC-5530), taken
   *  from the encounter-confirm prompt the library opens with the record and kept past the prompt's
   *  decline and past the window's end, until the own credential is issued or the contact is gone
   *  (#479; an ended window must stay known); absent in caches written before 3.0.5 */
  readonly counter?: Readonly<Record<string, { readonly until: number }>>
}

/** The cards this device displays with an offer for the custody carrier (TRANSPORT.md "The displayed
 *  card's instance"), by challenge: N moves here from the show act's input in the transaction that
 *  finishes the act (the finished record keeps no input), so a card whose challenge is still open
 *  after a restart gets its instance again. Dropped once the holder resolves its challenge `unknown`. */
export type DisplayedCards = Readonly<Record<string, { readonly c: string; readonly nonce: string; readonly rkid: string; readonly issuedAt: number }>>

export const EMPTY_ENCOUNTERS: EncounterCache = { own: {}, sent: {}, met: {} }

/** The projection ledger (§2.9 "SystemItem"): the last booked extract per contact and the prompts
 *  seen, so the next sync books what changed as an observed line. */
export interface Ledger {
  readonly contacts: Readonly<Record<string, LedgerContact>>
  /** `carded`: its card stands in the conversation; absent in entries booked before it existed, among
   *  them group invitations an app without groups booked and gave no card */
  readonly prompts: Readonly<Record<string, { readonly contactId: string | null; readonly kind: string; readonly openedAt: number; readonly carded?: true }>>
}

/** One booked contact. `name`, `image` and `received` are what was last shown: kept as they were while the
 *  contact is blocked, so a profile update under a block is processed but never shown (Message Tasks
 *  6230, `profile/0.1` "process, do not show"); absent in entries booked before they existed. */
export interface LedgerContact {
  readonly verification: string
  readonly given: boolean
  readonly received: boolean
  readonly blocked: boolean
  readonly name?: string | null
  readonly image?: string | null
}

export const EMPTY_LEDGER: Ledger = { contacts: {}, prompts: {} }

/** A conversation line the adapter owns (log store). */
export type LogLine =
  | {
      readonly kind: 'system'
      readonly id: string
      readonly key: ConversationKey
      readonly at: number
      readonly system: SystemKind
      readonly basis: SystemItem['basis']
      readonly subject?: string
      /** the group the line is about (an invitation): its name is read when the line is shown */
      readonly group?: string
    }
  | {
      readonly kind: 'decision'
      readonly id: string
      readonly key: ConversationKey
      readonly at: number
      readonly decision: string
      /** the prompt's kind, kept past its answer */
      readonly of?: 'encounter-confirm' | 'group-invite'
      /** for a group invitation: the group's name as the invitation states it, kept past the answer */
      readonly groupName?: string
      /** written with the own deciding intent (§3.4 step 4): survives the journal's clean-up */
      readonly resolution?: DecisionResolution
    }
  | MessageLine

/** A message in the app's history (architecture §2.9 "MessageItem"): received ones taken over from
 *  the library's inbox (id `msg:in:<inbox id>`), own ones from the send intent (`msg:out:<draftKey>`).
 *  `at` is the display time: min(sentAt, receivedAt) for received (Message Tasks 4430), sentAt for own. */
export interface MessageLine {
  readonly kind: 'message'
  readonly id: string
  readonly key: ConversationKey
  readonly at: number
  readonly dir: 'in' | 'out'
  readonly contactId: string
  readonly text: string
  /** null while an own message is held unsent */
  readonly mid: string | null
  readonly replyTo: string | null
  readonly sentAt: number
  readonly receivedAt: number | null
  /** own: the document digest whose sender status deliveryStatus answers */
  readonly digest: string | null
  /** own: the draft key of the composer (dedupe) */
  readonly draftKey: string | null
  /** own: why the app holds it unsent */
  readonly held: Extract<DeliveryState, { phase: 'held' }>['reason'] | null
  /** own: the last sender status read from a snapshot */
  readonly status: DeliveryState | null
}

/** Where a line stands in its conversation: display time, then system before decision before
 *  message, then mid (messages, 4430) or id. One key for the order, the read mark and unread (R1-4). */
export interface OrderKey {
  readonly at: number
  readonly rank: number
  readonly tie: string
}

export function orderKey(l: LogLine): OrderKey {
  return { at: l.at, rank: l.kind === 'system' ? 0 : l.kind === 'decision' ? 1 : 2, tie: l.kind === 'message' ? (l.mid ?? l.id) : l.id }
}

export function compareOrder(a: OrderKey, b: OrderKey): number {
  return a.at - b.at || a.rank - b.rank || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0)
}

/** Read marks per conversation (architecture §2.9 "unread"): the order key of the last item shown. */
export type ReadMarks = Readonly<Record<string, OrderKey>>

export const KV = {
  applied: 'applied',
  encounters: 'encounters',
  ledger: 'ledger',
  clock: 'clock',
  reads: 'reads',
  /** prefix of the VTI mediator adapter's ack state per relationship (`ack/<relationship id>`) */
  acks: 'ack/',
  /** the cards displayed with a carrier offer, by challenge, until their challenge ends (`DisplayedCards`) */
  displayed: 'displayed',
  /** per shared-connect enactment that closed with documents owed: when they last went to a socket
   *  (shared-connect-carriage.ts; `Record<enactment id, device time>`; the pace of the attempts, no
   *  evidence of delivery) */
  connectAttempts: 'connect-attempts',
} as const

/** two decimals of the library (commitSeq) compared: negative, zero or positive */
const compareDec = (a: string, b: string): number => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0)

/** The sent card of a person, asked for under any of its ids (`ids`: the entry and its aliases). A card is
 *  kept under the contact it was made for; a person joined from several contacts can hold several. The one
 *  scanned last is the person's, by the place of its scan in the library's commits. Cards a version before
 *  that kept are older than any with a place, and among themselves told apart by the time of their meeting,
 *  then by their id: one answer whatever id was asked, also with equal times. Null: none. (Whether that
 *  meeting's record still takes a counter-step is the library's to know.) */
export function sentCardOf(encounters: EncounterCache, ids: readonly string[]): string | null {
  const later = (a: string, b: string): boolean => {
    const sa = encounters.sent[a]?.seq
    const sb = encounters.sent[b]?.seq
    if (sa !== undefined || sb !== undefined) {
      if (sa === undefined || sb === undefined) return sa !== undefined
      const c = compareDec(sa, sb)
      if (c !== 0) return c > 0
    }
    const ta = encounters.met[a]?.lastMetAt ?? 0
    const tb = encounters.met[b]?.lastMetAt ?? 0
    return ta !== tb ? ta > tb : a > b
  }
  const latest = ids.filter((id) => encounters.sent[id] !== undefined).reduce<string | null>((best, id) => (best === null || later(id, best) ? id : best), null)
  return latest === null ? null : (encounters.sent[latest]?.qr ?? null)
}

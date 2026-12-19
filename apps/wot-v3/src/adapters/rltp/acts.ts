// The human acts the command service runs, by command name, over the holder (architecture §2.7,
// §3.4). One table: the journal names the command, a repeat finds the same function and gives it
// the journaled input and the same actId, so the library's act journal makes it idempotent.

import type { ActError, ActResult, CarrierOffer, Holder, HolderEvent, SharedConnectView } from '@real-life/trust-protocol'
import { CHALLENGE_MAX_AGE, sharedConnect as sc } from '@real-life/trust-protocol'
import { encodeCardLink } from './card-link'
import { FOREIGN } from './projection'
import type { CommandName, ConnectionId, ContactId, DecisionId, EncounterOutcome, GroupId, MessageId } from '../../port'
import type { LogLine, MessageLine } from './app-data'
import type { IntentPolicy } from './journal'

export interface ActOpts {
  readonly when: number
  readonly actId: string
  /** an act of the contact order: the contact's `joined` mark as the gesture saw it. The library refuses
   *  a lifting act with `contact-joined` once it changed (CONTACT-ORDER.md "A contact joined meanwhile") */
  readonly ifJoined?: string
}

/** what an act needs of its opening beside the holder */
export interface ActContext {
  /** the library's carrier offer from the journaled one in the act input (carrier-offer.ts) */
  offer(raw: unknown): Promise<CarrierOffer | undefined>
  /** where the documents of a connection ceremony travel (shared-connect 0.1): the build's carrier as
   *  the relay of the per-encounter messaging identity, configuration known offline too; null without a
   *  carrier that has such wires (then the two codes are the only way, the link names no relay) */
  readonly relays: readonly { readonly kind: string; readonly address: string }[] | null
  /** tests and the harness only (RltpPortDeps.ceremony 'card'): the shown code is the card of encounter-scan */
  readonly legacyCard: boolean
  /** the app is in front now (a human act that opens a contact runs only then) */
  foreground(): boolean
  /** the session's time now: the device time, never behind a time this device already used (an act run
   *  late, a recovery, reads its preconditions and deadlines at this time; a clock set back reopens none) */
  now(): number
}

/** how long a shown code is valid (shared-connect 0.1 caps a code read in person at ten minutes) */
export const CODE_MINUTES = 10
/** the host of the links this app shows (its app link; card-link.ts uses the same host for cards) */
export const LINK_ORIGIN = 'https://web-of-trust.de'

/** the own name a code or a proposal states: the profile's, absent while there is none */
async function ownName(h: Holder): Promise<{ name: string } | Record<string, never>> {
  const name = (await h.profile()).name
  return typeof name === 'string' && name.length > 0 ? { name } : {}
}

/** `_exp` of a trigger link this holder wrote, in milliseconds, for showing its end: read from the fragment
 *  as the library reads it (an act answering a link reads it with the library's own reader) */
export function linkExpiry(link: string): number {
  const hash = link.indexOf('#')
  if (hash < 0) return 0
  for (const kv of link.slice(hash + 1).split('&')) {
    const at = kv.indexOf('=')
    const v = at < 0 ? '' : kv.slice(at + 1)
    if (kv.slice(0, at) === '_exp' && /^[1-9][0-9]{0,11}$/.test(v)) return Number(v) * 1000
  }
  return 0
}

/** until when (ms) the inviter takes a proposal for its link and accepts it: the link's `_exp` plus the
 *  ceremony's clock tolerance (the code in front of the person, with the tolerance the holder takes a
 *  proposal with) */
export function proposalValidUntil(link: { readonly exp: number }): number {
  return (link.exp + sc.CLOCK_TOLERANCE_S) * 1000
}

/** An act bound to a deadline (a link's end, a prompt's). An act that committed under this actId is
 *  answered with the library's journaled result and nothing runs again (its inputs may have changed
 *  since, a profile name). Otherwise `open` reads the act's inputs and deadline, and the deadline is read
 *  against the session's time of the act (`ctx.now`), never against the journaled time of the intent (an
 *  intent may wait in the app's journal past it): `past` names the refusal for a deadline passed (null:
 *  none), read with no pause before `run` starts the holder's act. */
async function beforeDeadline(h: Holder, o: ActOpts, ctx: ActContext, open: () => Promise<{ past: (now: number) => ActError | null; run: () => Promise<ActResult> }>): Promise<ActOutcome> {
  const rp = await h.replay(o.actId, ctx.now())
  if (rp.ok) return { ok: true, outbound: [], events: [...rp.result.events] }
  const { past, run } = await open()
  const refused = past(ctx.now())
  return refused !== null ? { ok: false, code: refused } : run()
}

/** a code past its end, as the core refuses one past its window (`code-expired` at the port) */
const CODE_ENDED: ActError = 'gate-expired'

/** An answer to a prompt: only before the prompt's own end; an acceptance of a proposal also only while the
 *  code it answers is valid (proposalValidUntil). A decline of a proposal issues nothing and is bound to the
 *  prompt's end alone. */
function answerPrompt(h: Holder, promptId: string, choice: 'accept' | 'decline', o: ActOpts, ctx: ActContext): Promise<ActOutcome> {
  return beforeDeadline(h, o, ctx, async () => {
    const prompt = (await h.prompts()).find((p) => p.id === promptId)
    const v = choice === 'accept' && prompt?.kind === 'shared-connect-confirm' ? (await h.sharedConnect()).find((x) => x.promptId === promptId) : undefined
    const promptEnd = prompt?.expiresAt ?? Infinity
    const codeEnd = v ? proposalValidUntil(v.link) : Infinity
    return { past: (now) => (now >= promptEnd ? 'prompt-expired' : now > codeEnd ? CODE_ENDED : null), run: () => h.decide(promptId, choice, o) }
  })
}

/** a later part of an act refused after an earlier one committed: the contact's state is partial,
 *  the record stays open until the part ran (CONTACT-ORDER.md "Failures") */
export interface PartialRefusal {
  readonly ok: false
  readonly code: ActError
  readonly partial: true
}
/** an act that checked its preconditions and ran nothing at the holder, with the reason it found */
export type Skipped = Extract<ActResult, { ok: true }> & { readonly skipped: string }
export type ActOutcome = ActResult | PartialRefusal | Skipped

export interface ActSpec {
  readonly policy: IntentPolicy
  /** the policy for one input, where it differs by input (#480). confirmCard: a displayed card's scan
   *  issues a credential, so a scan lost during the act asks the human again (confirm-again, N3); a
   *  sent card's capture issues nothing (RLTP-ENC-5710), so it is a replay act: settled from the
   *  library's journal, else expired, never asked about, and the card is captured anew. */
  policyFor?(input: Readonly<Record<string, unknown>>): IntentPolicy
  run(h: Holder, input: Readonly<Record<string, unknown>>, o: ActOpts, ctx: ActContext): Promise<ActOutcome>
  /** the port value of a committed act, from its events (and its input) */
  outcome(events: readonly HolderEvent[], input: Readonly<Record<string, unknown>>): unknown
  /** lines the act leaves in the app's history, written in the transaction that finishes the intent
   *  (§3.4 step 4, N4): on success from the events, on a refusal from the code */
  lines?(r: { ok: true; events: readonly HolderEvent[] } | { ok: false; code: string }, input: Readonly<Record<string, unknown>>, when: number): readonly LogLine[]
  /** an act of the contact order (CONTACT-ORDER.md): every gesture of these commands and every
   *  recovery of their records runs in the contact's serial section, as a queue; a newer gesture
   *  replaces an older open one only when it sets every part the older one sets */
  readonly ordered?: true
  /** the lanes of an ordered act: the parts of the contact's state it sets (the class settings of
   *  Trust 2810 and the block), every effect the act has. A gesture supersedes an older open record
   *  only when its lanes cover the older one's whole; otherwise the older one runs first (review 483,
   *  rounds 1 to 3). Default: the command's name. */
  lanes?(input: Readonly<Record<string, unknown>>): readonly string[]
  /** where the command's dedupe key (`command|<part>|…`, index.ts) holds `input.contactId`: the command
   *  knows which part of its key is a contact. None: its key names no contact (a draft, a prompt, a code). */
  readonly keyContact?: number
}

/** why the back-code act does not run for this ceremony now; null when it may */
export function notShown(v: SharedConnectView | undefined, now: number, foreground: boolean): 'closed' | 'accepted' | 'expired' | 'background' | null {
  if (!v || v.role !== 'responder' || v.status !== 'open') return 'closed'
  if (v.accepted) return 'accepted'
  if (now >= v.link.exp * 1000) return 'expired'
  if (!foreground) return 'background'
  return null
}

/** the refusals on which the app keeps a message unsent (Message Tasks 5.1) */
export const HELD = ['not-ready', 'blocked', 'no-own-channel'] as const

export function ownMessageLine(input: Readonly<Record<string, unknown>>, when: number, patch: Partial<MessageLine>): MessageLine {
  const contactId = String(input.contactId)
  const draftKey = String(input.draftKey)
  return {
    kind: 'message',
    id: `msg:out:${draftKey}`,
    key: `c:${contactId}`,
    at: when,
    dir: 'out',
    contactId,
    text: String(input.text),
    mid: null,
    replyTo: typeof input.replyTo === 'string' ? input.replyTo : null,
    sentAt: when,
    receivedAt: null,
    digest: null,
    draftKey,
    held: null,
    status: null,
    ...patch,
  }
}

const ev = <T extends HolderEvent['type']>(events: readonly HolderEvent[], type: T) =>
  events.filter((e): e is Extract<HolderEvent, { type: T }> => e.type === type)

/** scan → scanned / recognized; capture → captured / already-captured (N9) */
export function encounterOutcome(events: readonly HolderEvent[], role: 'displayed' | 'sent'): EncounterOutcome {
  if (role === 'sent') {
    const rec = ev(events, 'encounter.recorded')[0]
    const prompt = ev(events, 'prompt.opened').find((p) => p.kind === 'encounter-confirm')
    if (rec && prompt) return { kind: 'captured', contactId: rec.contactId as ContactId, decision: prompt.promptId as DecisionId }
    return { kind: 'already-captured', contactId: (rec?.contactId ?? null) as ContactId | null }
  }
  const chained = ev(events, 'contact.chained')[0]
  if (chained) return { kind: 'recognized', contactId: chained.contactId as ContactId }
  const accepted = ev(events, 'encounter.accepted').find((e) => e.mutual)
  if (accepted) return { kind: 'completes', contactId: accepted.contactId as ContactId }
  const scanned = ev(events, 'encounter.scanned')[0] ?? ev(events, 'encounter.recorded')[0]
  return { kind: 'scanned', contactId: (scanned?.contactId ?? '') as ContactId }
}

/** Two acts as one result: the second only after the first committed; outbound, events and due
 *  times of both. A refusal of the first is the answer; the second's refusal too. */
function merge(a: ActResult, b: ActResult): ActResult {
  if (!a.ok) return a
  if (!b.ok) return b
  const due = [a.nextDueAt, b.nextDueAt].filter((x): x is number => x !== undefined)
  return { ok: true, outbound: [...a.outbound, ...b.outbound], events: [...a.events, ...b.events], ...(due.length ? { nextDueAt: Math.min(...due) } : {}) }
}

/** the library's answer to a lifting act whose contact had an entry or a relationship joined in since
 *  the gesture was taken: final, the gesture did not see what the join brought */
const JOINED = 'contact-joined'

/** A state act of two library acts under part ids of the one intent (§2.7 rule 2): each part answers
 *  from the library's act journal when it committed, else it runs (CONTACT-ORDER.md "parts"). A first
 *  run and every recovery are the same call: a part never runs twice under its actId, a missing part
 *  is completed, also at and after the deadline. These acts set a state on this device and send
 *  nothing the other side sees; past the library's retention a part runs again and sets the same
 *  state. */
async function parts(h: Holder, when: number, list: readonly (readonly [string, () => Promise<ActResult>])[]): Promise<ActOutcome> {
  let out: ActResult | null = null
  for (const [actId, run] of list) {
    const rp = await h.replay(actId, when)
    const r: ActResult = rp.ok ? { ok: true, outbound: [], events: [...rp.result.events] } : await run()
    // a part refused after a committed one: partial, the record must stay open for this part. Not so
    // where the contact was joined meanwhile: that answer stays, the part is not run (JOINED)
    if (!r.ok) return out && r.code !== JOINED ? { ok: false, code: r.code, partial: true } : r
    out = out ? merge(out, r) : r
  }
  return out ?? { ok: true, outbound: [], events: [] }
}

const str = (input: Readonly<Record<string, unknown>>, k: string): string => {
  const v = input[k]
  if (typeof v !== 'string') throw new Error(`act input ${k} missing`)
  return v
}

export const ACTS: Partial<Record<CommandName, ActSpec>> = {
  showCard: {
    policy: 'discard',
    // the shown code is the trigger link of the connection ceremony (shared-connect 0.1), the one ceremony
    // of the app, with or without a carrier in reach: a link shown in person carries this side's card, so
    // the responder's back-code opens both contacts without a carrier (lib 0.22.0)
    run: async (h, i, o, ctx) => {
      const carrier = await ctx.offer(i.carrier)
      // the offer makes the relationship the ceremony opens a carried one (lib 0.17.0)
      // tests and the harness: the card of encounter-scan, as the app showed it before (its carrier offer
      // signs this side's delivery hint for C into the card, lib 0.8.0)
      if (ctx.legacyCard) return h.show(carrier ? { ...o, carrier } : o)
      // the link on the app's own host: a camera scan opens the app (an app link), a page explains the code
      // to someone without it; the flow stays the registered URI
      // a smaller code: the messaging identity without the `.A` segment (nothing of this ceremony is signed for
      // assertionMethod under it; Keyring and Consensual read .V.E, checked 17 Dec 2026). The code carries the card;
      // the adapter adds the same invitation without it (`compact`) for the flow to show while its wire holds
      return h.sharedConnectShow({ relays: (ctx.relays ?? []).map((r) => ({ ...r })), minutes: CODE_MINUTES, channel: 'displayed', origin: LINK_ORIGIN, assertion: false, ...(await ownName(h)), ...(carrier ? { carrier } : {}) }, o)
    },
    outcome: (events, i) => {
      const link = ev(events, 'sharedconnect.shown')[0]
      // the code's instance is its enactment: the proposal that answers it names it (E9)
      if (link) return { qr: link.link, expiresAt: linkExpiry(link.link), card: link.id }
      const shown = ev(events, 'encounter.shown')[0]
      if (!shown) return null
      const issued = (shown.card as { challenge?: { issuedAt?: unknown } }).challenge?.issuedAt
      const issuedAt = typeof issued === 'string' ? Date.parse(issued) : 0
      // the card's instance is its N, journaled with the act's carrier offer (TRANSPORT.md "The
      // displayed card's instance"); a card shown without an offer has none
      const offer = i.carrier as { nonce?: unknown } | undefined
      const card = typeof offer?.nonce === 'string' ? offer.nonce : null
      return { qr: encodeCardLink(shown.card), expiresAt: issuedAt + CHALLENGE_MAX_AGE, card }
    },
  },
  confirmCard: {
    policy: 'confirm-again',
    policyFor: (i) => (i.role === 'sent' ? 'replay' : 'confirm-again'),
    // the scanner's sent card carries its delivery hint for C (lib 0.8.0); a capture offers none
    run: async (h, i, o, ctx) => {
      // a trigger link: the responder's proposal; `scan` only for a code this device's camera read
      if (typeof i.link === 'string') {
        const link = i.link
        return beforeDeadline(h, o, ctx, async () => {
          const carrier = await ctx.offer(i.carrier)
          const name = await ownName(h)
          // the link's end as the library's reader takes it (`_exp` of the fragment; valid before it); a link
          // it refuses otherwise is the holder's to refuse. Expired once is expired later: the time never runs back
          const read = await sc.readSharedConnectLink(link, Math.floor(ctx.now() / 1000))
          const end = read.ok ? read.link.exp * 1000 : read.reason === 'expired' ? 0 : Infinity
          return {
            past: (now) => (now >= end ? CODE_ENDED : null),
            run: () => h.sharedConnectPropose({ link, relays: (ctx.relays ?? []).map((r) => ({ ...r })), channel: i.origin === 'camera' ? 'scan' : 'link', assertion: false, ...name, ...(carrier ? { carrier } : {}) }, o),
          }
        })
      }
      if (i.role === 'sent') return h.captureSentCard(i.card as never, o)
      const carrier = await ctx.offer(i.carrier)
      return h.scan(i.card as never, carrier ? { ...o, carrier } : o)
    },
    outcome: (events, i) => {
      const proposed = ev(events, 'sharedconnect.proposed')[0]
      if (proposed) return { kind: 'proposed', connection: proposed.id as ConnectionId, contactId: null } satisfies EncounterOutcome
      return encounterOutcome(events, i.role === 'sent' ? 'sent' : 'displayed')
    },
  },
  // the responder's back-code (shared-connect without a carrier, lib 0.22.0): the own proposal as a code for
  // the inviter's camera; the act opens this side's contact from the inviter's card in the link. The same
  // code every time, the contact opens once: a repeat runs again. Its preconditions are read here, right
  // before the holder's act, also for a late run or a recovery, never taken over from a screen: the
  // responder's ceremony, open, not accepted (an acceptance over the carrier opened no contact from the
  // code), its link not ended, the app in front. Otherwise nothing runs and nothing is shown (`notShown`)
  showBackCode: {
    policy: 'replay',
    run: async (h, i, o, ctx) => {
      const v = (await h.sharedConnect()).find((x) => x.id === str(i, 'connection'))
      // the reason found here travels unchanged into the act's result (never read again later)
      const why = notShown(v, ctx.now(), ctx.foreground())
      if (why !== null) return { ok: true, outbound: [], events: [], skipped: why }
      // a full rendering scanned after the smaller one: the core takes its card if it is this invitation's (lib 0.48)
      return h.sharedConnectBack({ id: str(i, 'connection'), origin: LINK_ORIGIN, ...(typeof i.link === 'string' ? { link: i.link } : {}) }, o)
    },
    outcome: (events) => {
      const shown = ev(events, 'sharedconnect.shown')[0]
      return shown ? { qr: shown.link } : null
    },
  },
  counterVerify: {
    policy: 'replay',
    keyContact: 1,
    run: (h, i, o, ctx) => (typeof i.promptId === 'string' ? answerPrompt(h, i.promptId, 'accept', o, ctx) : h.counter(str(i, 'contactId'), o)),
    outcome: (_e, i) => (typeof i.promptId === 'string' ? { decided: { prompt: i.promptId, choice: 'accept' } } : null),
  },
  // Trust is a setting on this device (Trust 2770, 2840): on sends the own anchor (an anchor-mapping),
  // nothing on the wire says "trust"; the other side derives "trusts you" from the verified anchor it
  // holds. Off sends nothing; what was disclosed stays disclosed. The pause is the star and the
  // blinded group star off (2780). The acts run in the contact order like block and unblock.
  giveTrust: {
    policy: 'replay',
    ordered: true,
    keyContact: 1,
    lanes: () => ['anchorMapping'],
    // trust toward a blocked contact stays as it is (the block pauses; paper §7.1): read here, right before
    // the act and behind every gesture taken before it, never from a screen. A committed act answers from
    // the library's journal first
    run: (h, i, o) =>
      parts(h, o.when, [
        [
          o.actId,
          async () => {
            const id = str(i, 'contactId')
            const contact = (await h.contacts()).find((c) => c.id === id || c.aliases.includes(id))
            // joined meanwhile comes first: the gesture did not see this contact, blocked or not (the library
            // judges the same again where the act commits)
            if (contact && o.ifJoined !== undefined && contact.joined !== o.ifJoined) return { ok: false, code: JOINED }
            return contact?.blocked ? { ok: false, code: 'blocked' } : h.trust(id, o)
          },
        ],
      ]),
    outcome: () => undefined,
  },
  withdrawTrust: {
    policy: 'replay',
    ordered: true,
    keyContact: 1,
    lanes: () => ['anchorMapping'],
    run: (h, i, o) => h.untrust(str(i, 'contactId'), o),
    outcome: () => undefined,
  },
  setPaused: {
    policy: 'replay',
    ordered: true,
    keyContact: 1,
    lanes: () => ['star', 'groupStar'],
    run: (h, i, o) => h.pauseTrust(str(i, 'contactId'), i.paused === true, o),
    outcome: () => undefined,
  },
  setClass: {
    policy: 'replay',
    ordered: true,
    keyContact: 1,
    lanes: (i) => [str(i, 'cls')],
    run: (h, i, o) => h.setClass(str(i, 'contactId'), str(i, 'cls') as never, str(i, 'setting') as never, o),
    outcome: () => undefined,
  },
  // The own profile (Trust 6b): one revision for every contact the profile class is on for, by
  // default the trusted ones (2760, 6455); the library delivers it and re-sends the current one when
  // the class turns on toward a contact (2850).
  // The person's own name for a contact (lib 0.49): the contact's, or, for another app's party that opened
  // no contact (`connect:<enactment>`), the enactment's. Local state only; the last name of the gesture wins.
  renameContact: {
    policy: 'replay',
    run: (h, i, o) => {
      const id = str(i, 'contactId')
      const name = typeof i.name === 'string' ? i.name : null
      return id.startsWith(FOREIGN) ? h.sharedConnectRename(id.slice(FOREIGN.length), name, o) : h.rename(id, name, o)
    },
    outcome: () => undefined,
  },
  setProfile: {
    policy: 'replay',
    run: (h, i, o) => h.setProfile(typeof i.image === 'string' ? { name: str(i, 'name'), image: i.image } : { name: str(i, 'name') }, o),
    outcome: () => undefined,
  },
  // Blocking is silent: the block plus the pause (paper §7.1); unblocking clears both (§7.6). Two
  // library acts under part ids of the one intent (§2.7 rule 2), in the contact order.
  block: {
    policy: 'replay',
    ordered: true,
    keyContact: 1,
    lanes: () => ['block', 'star', 'groupStar'],
    run: (h, i, o) =>
      parts(h, o.when, [
        [`${o.actId}:block`, () => h.block(str(i, 'contactId'), { ...o, actId: `${o.actId}:block` })],
        [`${o.actId}:pause`, () => h.pauseTrust(str(i, 'contactId'), true, { ...o, actId: `${o.actId}:pause` })],
      ]),
    outcome: () => undefined,
  },
  unblock: {
    policy: 'replay',
    ordered: true,
    keyContact: 1,
    lanes: () => ['block', 'star', 'groupStar'],
    // Refused because the contact was joined meanwhile, the person keeps its block, and a block is whole:
    // an older block this gesture replaced before it ran may have left the pause open, so the pause is
    // set where the person is blocked (a restricting act, it asks no mark). Its failure keeps the record open
    run: async (h, i, o) => {
      const id = str(i, 'contactId')
      const r = await parts(h, o.when, [
        [`${o.actId}:unblock`, () => h.unblock(id, { ...o, actId: `${o.actId}:unblock` })],
        [`${o.actId}:resume`, () => h.pauseTrust(id, false, { ...o, actId: `${o.actId}:resume` })],
      ])
      if (r.ok || r.code !== JOINED) return r
      const whole = await parts(h, o.when, [
        [
          `${o.actId}:whole`,
          async () => ((await h.contacts()).find((c) => c.id === id || c.aliases.includes(id))?.blocked ? h.pauseTrust(id, true, { when: o.when, actId: `${o.actId}:whole` }) : { ok: true, outbound: [], events: [] }),
        ],
      ])
      return whole.ok ? r : { ok: false, code: whole.code, partial: true }
    },
    outcome: () => undefined,
  },
  send: {
    policy: 'replay',
    run: (h, i, o) => h.sendMessage(str(i, 'contactId'), str(i, 'text'), typeof i.replyTo === 'string' ? { ...o, replyTo: i.replyTo } : o),
    outcome: (_e, i) => ({ messageId: `msg:out:${str(i, 'draftKey')}` as MessageId }),
    lines(r, input, when) {
      if (r.ok) {
        const sent = ev(r.events, 'message.sent')[0]
        if (!sent) return []
        // whole seconds like the document's sentAt (3030); the fence refines it from the submission
        const at = Math.floor(when / 1000) * 1000
        return [ownMessageLine(input, at, { mid: sent.mid, digest: sent.digest, status: { phase: 'submitted' } })]
      }
      const held = (HELD as readonly string[]).includes(r.code) ? (r.code as (typeof HELD)[number]) : null
      if (held) return [ownMessageLine(input, when, { held, status: { phase: 'held', reason: held } })]
      // any other refusal after the journal took the text: the text stays, not delivered, with "send
      // again as a new message" (review 421 R8-2)
      return [ownMessageLine(input, when, { status: { phase: 'failed', reason: 'rejected', retry: { ok: false, reason: 'not-supported' } } })]
    },
  },
  // Groups (Membership Tasks on Access stage 1): the group is a log every member holds. Founding and
  // leaving are own operations in it; an invitation goes to a contact over its relationship, and the
  // contact's accept (its `decide`) makes this device author the admission.
  foundGroup: {
    policy: 'replay',
    run: (h, i, o) => h.foundGroup({ name: str(i, 'name'), ...(typeof i.listed === 'boolean' ? { listed: i.listed } : {}) }, o),
    outcome: (events) => {
      const founded = ev(events, 'group.founded')[0]
      return founded ? { groupId: founded.groupId as GroupId } : null
    },
  },
  invite: {
    policy: 'replay',
    keyContact: 2,
    run: (h, i, o) => h.invite(str(i, 'groupId'), str(i, 'contactId'), o),
    outcome: () => undefined,
    // the inviter's own line in the conversation with the invited contact
    lines(r, input, when) {
      if (!r.ok) return []
      const contactId = str(input, 'contactId'), groupId = str(input, 'groupId')
      return [{ kind: 'system', id: `sys:invite:${groupId}:${contactId}`, key: `c:${contactId}`, at: when, system: 'invited', basis: 'own-act', subject: contactId, group: groupId }]
    },
  },
  vouch: {
    policy: 'replay',
    run: (h, i, o) => h.vouchFor(str(i, 'groupId'), str(i, 'member'), o),
    outcome: () => undefined,
  },
  leaveGroup: {
    policy: 'replay',
    run: (h, i, o) => h.leaveGroup(str(i, 'groupId'), o),
    outcome: () => undefined,
  },
  // the deadlines of the answer read at the act (answerPrompt)
  decide: {
    policy: 'replay',
    run: (h, i, o, ctx) => answerPrompt(h, str(i, 'promptId'), i.choice === 'decline' ? 'decline' : 'accept', o, ctx),
    outcome: (_e, i) => ({ decided: { prompt: str(i, 'promptId'), choice: i.choice === 'decline' ? 'decline' : 'accept' } }),
  },
}

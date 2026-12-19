// Read models of the app port (architecture §2.3). Screens see only these, never core views.

import type { ActId, CardRef, ConnectionId, ContactId, ConversationKey, DecisionId, GroupId, MemberRef, MessageId } from './ids'
import type { CardPreview, CommandName, SafetyTarget } from './commands'

// ── Contacts ────────────────────────────────────────────────────────────────
/** 'introduced': came through an introduction, no encounter (design ◇). 'link': connected over a link in
 *  a connection ceremony, not in person (no trust until the two scan each other). */
export type Verification = 'mutual' | 'outgoing' | 'incoming' | 'met' | 'introduced' | 'link'

export interface TrustState {
  /** I gave trust */
  readonly given: boolean
  /** I was given trust */
  readonly received: boolean
  /** disclosure paused (nothing new flows) */
  readonly paused: boolean
  /** given, but not yet issued everywhere */
  readonly pending: boolean
}

export type Availability = { readonly ok: true } | { readonly ok: false; readonly reason: UnavailableReason }
export type UnavailableReason =
  | 'not-verified'
  | 'already-done'
  | 'blocked'
  | 'in-flight'
  | 'locked'
  /** announced, not built (introductions) */
  | 'later'
  /** this core cannot do it */
  | 'not-supported'
  /** the counter-step's issuance window ended (Encounter RLTP-ENC-5530): a new encounter is needed */
  | 'window-closed'
  /** needs network */
  | 'offline-required'

export interface ContactActions {
  readonly counterVerify: Availability
  readonly verifyAgain: Availability
  readonly giveTrust: Availability
  readonly withdrawTrust: Availability
  readonly pause: Availability
  readonly invite: Availability
  readonly introduce: Availability
  /** report and block (paper §6): a mail draft to the publisher, the contact blocked on this device */
  readonly report: Availability
  readonly block: Availability
  readonly unblock: Availability
  readonly remove: Availability
  /** the person's own name for the contact (renameContact) */
  readonly rename: Availability
}

export interface ContactSummary {
  readonly id: ContactId
  /** the person's own name for the contact, else its profile's name, else the name from the card or the
   *  introduction, else null */
  readonly name: string | null
  /** checked data: URL from profile@1 */
  readonly image: string | null
  readonly verification: Verification
  readonly trust: TrustState
  readonly blocked: boolean
  /** false: a contact of another app from a connection ceremony, whose credential is held but which
   *  gives no channel: no conversation, no trust, until messages across apps exist */
  readonly channel: boolean
  /** ids that now resolve to this contact: a second encounter joined into it (Trust 6a.4), entries
   *  merged into it (2140). A flow that holds such an id follows it here */
  readonly aliases: readonly ContactId[]
}

export interface ConversationPreview {
  readonly kind: 'message' | 'system' | 'decision'
  readonly authorLabel: AuthorLabel | null
  /** message text; for system/decision empty, the text comes from `i18n` */
  readonly text: string
  readonly i18n?: { readonly key: string; readonly values: Readonly<Record<string, string>> }
  readonly at: number
}

export interface ConversationSummary {
  readonly key: ConversationKey
  readonly preview: ConversationPreview | null
  readonly unread: number
  /** the first unread message, by the same read marks as `unread`: where the conversation opens. Null
   *  without one. Not derivable from the count: read and unread messages can alternate (a conversation
   *  joined from two contacts keeps the read mark of each) */
  readonly firstUnread: string | null
  readonly openDecisions: number
  readonly lastActivityAt: number | null
  readonly muted: boolean
}

/** One row of the contact list (messenger pattern: contact plus their conversation). */
export interface ContactListItem extends ContactSummary {
  readonly conversation: ConversationSummary
}

/** The trust classes of Trust §2a: what a person reveals to a contact, each with its setting (2810). */
export type TrustClass = 'star' | 'groupStar' | 'anchorMapping' | 'sealedGroupStar' | 'profile'
export type ClassSetting = 'default' | 'on' | 'off'
export interface ClassState {
  readonly setting: ClassSetting
  /** resolved: on toward this contact (2760, 2840) */
  readonly on: boolean
}

export interface ContactDetail extends ContactSummary {
  /** every class toward the contact; the anchor mapping on is the trust (2770) */
  readonly classes: Readonly<Record<TrustClass, ClassState>>
  readonly introducedBy: ContactId | null
  readonly metAt: number | null
  readonly lastMetAt: number | null
  /** null = unknown, never pretend "empty" */
  readonly sharedGroups: readonly GroupId[] | null
  /** contacts this contact says you share (Trust §5, the contact's star): the claim of the contact,
   *  nothing proven. null = no star of theirs arrived yet, never pretend "empty" */
  readonly sharedContacts: readonly { readonly id: ContactId; readonly name: string | null }[] | null
  /** the name the person gave the contact on this device (never sent); null without one */
  readonly ownName: string | null
  /** the name of the contact's verified profile, as the contact states it; null without a profile */
  readonly profileName: string | null
  readonly actions: ContactActions
}

// ── Conversations ───────────────────────────────────────────────────────────
export type AuthorLabel =
  | { readonly kind: 'self' }
  | { readonly kind: 'contact'; readonly contactId: ContactId; readonly name: string | null }
  /** "Member 4F" */
  | { readonly kind: 'member'; readonly handle: string; readonly member: MemberRef }

/** Sender status of an own message. Mapping to the design words in architecture §6.3. */
export type DeliveryState =
  | { readonly phase: 'committing' }
  /** kept unsent by the app (Message Tasks 5.1): not-ready until a document of the contact arrived on
   *  the relationship, then sent by the app on its own; a block of the contact ends the wait (then blocked,
   *  also after an unblock); blocked / no-own-channel stay held */
  | { readonly phase: 'held'; readonly reason: 'not-ready' | 'blocked' | 'no-own-channel' }
  /** the app cannot tell whether this message went out: its act is unknown to the library's journal
   *  (it never committed, or it left the journal), or its limit passed. It may have reached the
   *  recipient; the text stays, sending it is a new message */
  | { readonly phase: 'expired' }
  | { readonly phase: 'queued'; readonly reason: 'offline' | 'transport-unreachable' | 'carrier-retry' }
  | { readonly phase: 'submitted' }
  /** taken by the carrier; `held`: the recipient answered with a next step (Delivery RLTP-DEL-6140):
   *  arrived, open there, no horizon ends it, only a late acknowledgement or a refusal */
  | { readonly phase: 'accepted'; readonly held?: boolean }
  | { readonly phase: 'delivered'; readonly late: boolean }
  | { readonly phase: 'partial'; readonly delivered: number; readonly of: number }
  | {
      readonly phase: 'failed'
      readonly reason: 'unroutable' | 'oversize' | 'expired' | 'rejected'
      /** for `rejected` refused by the recipient: the framework's error code (e.g. `unsupportedType`) */
      readonly code?: string
      readonly retry: Availability
    }

export interface MessageItem {
  readonly kind: 'message'
  readonly id: MessageId
  readonly author: AuthorLabel
  readonly text: string
  readonly at: number
  readonly origin: 'this-device' | 'other-device' | 'received'
  /** own messages only */
  readonly delivery: DeliveryState | null
  /** authenticated by the core (Message Tasks 0.2: a MAC under the relationship key, not a signature) */
  readonly signed: boolean
  readonly selectableForReport: boolean
  /** the sender's statement and, for received messages, the arrival (Message Tasks 4430; a report names both) */
  readonly sentAt?: number
  readonly receivedAt?: number | null
  /** the earlier message of this conversation this one answers; only when the app found it there */
  readonly replyTo?: { readonly id: MessageId; readonly author: AuthorLabel; readonly text: string }
}

export type SystemKind =
  | 'mutual'
  | 'nowMutual'
  | 'remet'
  | 'incoming'
  | 'outgoing'
  | 'introducedBy'
  | 'trustBoth'
  | 'trustOut'
  | 'trustIn'
  | 'trustWithdrawn'
  | 'paused'
  | 'resumed'
  | 'introduced'
  | 'invited'
  | 'invitedInto'
  | 'vouched'
  | 'admitted'
  | 'founded'
  | 'joined'
  | 'left'
  | 'reported'
  | 'blocked'
  | 'unblocked'

export interface SystemItem {
  readonly kind: 'system'
  readonly id: string
  readonly system: SystemKind
  readonly at: number
  readonly subject?: ContactId
  readonly values?: Readonly<Record<string, string | number>>
  /** Where the line knows what it says from:
   *  'own-act'  the completed own intent (exact);
   *  'event'    a core event the running process took over (exact);
   *  'observed' the difference of two projections: an observed change of state, not an event.
   *             Text is therefore always state-shaped, never action-shaped. */
  readonly basis: 'own-act' | 'event' | 'observed'
}

export interface DecisionCardItem {
  readonly kind: 'decision'
  readonly id: string
  readonly decision: DecisionId
  /** what was asked, where the device still knows it: the result line words an answer by it */
  readonly of?: Decision['kind']
  /** for a group invitation: the group it invited into, where the device still knows its name */
  readonly groupName?: string
  readonly at: number
  /** open: current decision from `decisions`; resolved: result line */
  readonly resolution: DecisionResolution | null
}

export interface DayDivider {
  readonly kind: 'day'
  readonly id: string
  /** YYYY-MM-DD in the local time zone */
  readonly day: string
}

export type ConversationItem = DayDivider | MessageItem | SystemItem | DecisionCardItem

export interface Conversation {
  readonly key: ConversationKey
  readonly title: string | null
  /** chronological, day dividers inserted */
  readonly items: readonly ConversationItem[]
  readonly hasEarlier: boolean
  /** blocked, not-member, locked, not-supported */
  readonly composer: Availability
}

// ── Connections ─────────────────────────────────────────────────────────────
/** One connection ceremony of this device (a shown code or a code read), until it is complete,
 *  declined or failed; a closed one stays listed while the core keeps it. */
export interface Connection {
  readonly id: ConnectionId
  /** 'inviter': this device showed the code; 'responder': it read one */
  readonly role: 'inviter' | 'responder'
  readonly status: 'open' | 'complete' | 'declined' | 'failed'
  /** the other side's name as its code or its proposal states it, unverified */
  readonly name: string | null
  /** the contact the complete ceremony opened, as it stands now (a contact it was joined into); null
   *  before, and for a counterpart whose app gives no channel */
  readonly contactId: ContactId | null
  /** the ceremony's contact was joined into a contact this device knew before: a second meeting with a
   *  known person, recognized after the ceremony (Trust 6a.4) */
  readonly recognized: boolean
  /** both sides read the code in one place */
  readonly met: boolean
  /** how the other side ended a failed ceremony: the code and the message of its error, as sent (its
   *  text, unverified); null otherwise */
  readonly failure: { readonly code: string; readonly message: string | null } | null
  /** the other side's app answered that its code was already used (it connected someone else): a decline that
   *  no person made. False for a person's decline, and where the other app does not say so */
  readonly spent: boolean
  /** when the ceremony closed (complete, declined, failed); null while open */
  readonly closedAt: number | null
  // What the core holds of the ceremony, read from its view on every bundle, never from a screen's history
  /** this side's code was read by a camera in one place: the scanner's `scan`, the shower's `displayed` */
  readonly camera: boolean
  /** the acceptance is made: the inviter accepted, or the responder received the inviter's acceptance
   *  (`accepted` of the core's view) */
  readonly accepted: boolean
  /** the responder showed its back-code (`backShown` of the core's view); false for the inviter */
  readonly backShown: boolean
  /** the link names a relay its documents travel through; false for a link of a device without a carrier;
   *  null while it is not resolved (unknown, never taken as an answer) */
  readonly relayed: boolean | null
  /** the other side's messaging identity, as the stored ceremony holds it; null before it is known */
  readonly theirDid: string | null
  /** the end of the code (`_exp` of the link); a back-code is shown no longer */
  readonly expiresAt: number
  /** until when the inviter takes a proposal for it (the end plus the ceremony's clock tolerance) */
  readonly validUntil: number
  /** the open confirmation of a proposal (inviter); null when none is open */
  readonly decision: DecisionId | null
}

// ── Decisions ───────────────────────────────────────────────────────────────
/** The own displayed card an incoming confirmation answers. */
export interface AnsweredCard {
  readonly card: CardRef
  /** when the card's code ends (the shown card's `expiresAt`): until then the person can still be
   *  in front of you (E6) */
  readonly validUntil: number
}
interface DecisionBase {
  readonly id: DecisionId
  readonly openedAt: number
  readonly expiresAt: number | null
  readonly state: 'open' | 'in-flight'
}
export type Decision =
  /** "X verified you" */
  | (DecisionBase & {
      readonly kind: 'encounter-confirm'
      readonly contactId: ContactId
      /** the own displayed card this confirmation answers (E9), while the app holds that card: the
       *  relationship that holds the card's N is the record of the card's challenge (VTI §1c
       *  RLTP-VTI-1260). Null: the bundle answers no card this device displayed with a carrier offer
       *  (no mediator, a chained re-encounter), or the card has ended and left the app */
      readonly answers: AnsweredCard | null
    })
  /** someone read the own code and proposes to connect: accept issues the own credential, decline
   *  tells the other side no and spends the code */
  | (DecisionBase & {
      readonly kind: 'connect-confirm'
      readonly connection: ConnectionId
      /** the name the proposal states, unverified */
      readonly name: string | null
      /** the own shown code it answers, while that code is valid */
      readonly answers: AnsweredCard | null
    })
  | (DecisionBase & {
      readonly kind: 'group-invite'
      readonly inviterId: ContactId
      /** null while the core does not expose the invitation context (the group is not in groups() before acceptance) */
      readonly groupName: string | null
      readonly candidacyChoice: Availability
    })
  | (DecisionBase & {
      readonly kind: 'vouch'
      readonly groupId: GroupId
      readonly member: MemberRef
      readonly memberName: string | null
      readonly have: number
      readonly need: number
    })
  | (DecisionBase & { readonly kind: 'introduction'; readonly introducerId: ContactId; readonly label: string | null })

/** Outcome of a decision that is no longer open. A vanished prompt proves neither choice nor actor;
 *  without evidence (own completed intent or durable core data) it is 'unknown'. */
export interface DecisionResolution {
  readonly choice: 'accept' | 'decline' | 'expired' | 'unknown'
  readonly by: 'this-device' | 'other-device' | 'counterpart' | 'system' | 'unknown'
  readonly at: number
  readonly basis: 'own-act' | 'lib-record' | 'observed'
}

// ── Groups ──────────────────────────────────────────────────────────────────
/** The own standing in a group: `joining` until the group confirms the admission, `member`, `left` by
 *  the own leave, `void` for a join that did not take effect. */
export type GroupMembership = 'joining' | 'member' | 'left' | 'void'

export interface GroupListItem {
  readonly id: GroupId
  readonly name: string
  readonly membership: GroupMembership
  readonly role: 'founder' | 'member'
  readonly knownMembers: number
  readonly myHandle: string
  readonly openAdmissions: number
  /** the join waits for its inviter's answer: you accepted the invitation and this contact has not
   *  admitted you yet (it may be away). The device holds nothing of the group but its name, so no
   *  member is known. `contactId` and `name` are null where the inviter is not known as a contact, or
   *  where several members invited and any of them can answer. null in every other standing, and once
   *  an inviter answered */
  readonly awaiting: { readonly contactId: ContactId | null; readonly name: string | null } | null
  readonly conversation: ConversationSummary
}

/** A member that invited another one, as the group states it. One who has left since has no name. */
export interface GroupInviter {
  readonly member: MemberRef
  readonly handle: string
  readonly self: boolean
  readonly contactId: ContactId | null
  readonly name: string | null
}

export interface GroupMember {
  readonly member: MemberRef
  readonly handle: string
  readonly self: boolean
  /** visible only with mutual trust */
  readonly contactId: ContactId | null
  readonly name: string | null
  /** through whom this member came in: every member whose invitation the group admitted it on (two
   *  where two members admitted the same person at once), none for the founder; null where the core
   *  does not tell */
  readonly invitedBy: readonly GroupInviter[] | null
}

export interface Admission {
  readonly member: MemberRef
  /** only with a shown candidacy */
  readonly name: string | null
  readonly have: number
  readonly need: number
  readonly iVouched: boolean
  readonly vouch: Availability
}

export interface GroupDetail extends GroupListItem {
  readonly visibleMembers: readonly GroupMember[]
  readonly anonymousMembers: number
  readonly admissions: readonly Admission[]
  readonly invitesOut: readonly { readonly contactId: ContactId; readonly state: 'sent' | 'answered' }[]
  readonly listed: boolean
  readonly vouchThreshold: number
  readonly actions: { readonly invite: Availability; readonly leave: Availability; readonly report: Availability }
}

/** Own running admission (design "open candidacies"). */
export interface Candidacy {
  readonly groupName: string
  readonly inviterId: ContactId | null
  readonly have: number | null
  readonly need: number | null
  readonly state: 'waiting' | 'admitted' | 'expired'
}

// ── Profile, standing, visibility, blocked ──────────────────────────────────
export interface ProfileModel {
  readonly name: string | null
  readonly image: string | null
  readonly anchorShort: string
  /** revision not yet delivered everywhere */
  readonly pending: boolean
}
export interface TrustStandingSummary {
  readonly trustYou: number
  readonly youTrust: number
  readonly mutuallyVerified: number
  readonly groups: number
}
export interface VisibilityEntry {
  readonly contactId: ContactId
  readonly name: string | null
  readonly paused: boolean
}
export interface BlockedEntry {
  readonly target: SafetyTarget
  /** name or handle */
  readonly label: string
  readonly since: number
}

// ── Identity, connectivity, capabilities ────────────────────────────────────
export type BiometricKind = 'face' | 'fingerprint' | 'iris' | 'device-credential'

/** How the vault is protected. Stored unencrypted in the vault head (architecture §5.2). */
export type ProtectionMode =
  /** vault password = 32 random bytes, only in the keystore; the human knows none */
  | 'biometric-only'
  /** own passphrase, no biometrics */
  | 'passphrase'
  /** own passphrase, additionally in the keystore behind biometrics */
  | 'passphrase+biometric'

/** What the unlock flow needs to choose its path (architecture §4.2 "Entsperren", boot matrix). */
export interface LockInfo {
  readonly protection: ProtectionMode
  /** kind of biometrics available now, null if none */
  readonly biometric: BiometricKind | null
  /** keystore entry invalid or gone: with biometric-only only recovery remains */
  readonly biometricLost: boolean
  /** unauthenticated hint field (N8): biometrics last failed with invalidated/missing; ask for the passphrase first */
  readonly bioUnusable: boolean
  /** vault in an unknown format: only recovery or deleting remains */
  readonly unsupported: boolean
  /** passphrase mode, biometrics available, the one-time offer not dismissed */
  readonly offerBiometric: boolean
}

export type IdentityState =
  | { readonly status: 'booting' }
  | { readonly status: 'storage-blocked' }
  | { readonly status: 'crypto-unavailable'; readonly missing: readonly string[] }
  /** Gen-2 legacy data found; resume = a reset was interrupted, continue without showing the notice again */
  | { readonly status: 'legacy-gen2'; readonly resume: boolean }
  /** interrupted setup (marker setup/holder): unlock by the vault head, then finish the setup (boot matrix) */
  | ({ readonly status: 'resuming'; readonly step: 'setup' } & LockInfo)
  /** restore switched, the old namespace is being removed at boot */
  | { readonly status: 'resuming'; readonly step: 'restore-switch' }
  /** interrupted delete. before-seal: keys still there (offer to unlock for deregistration or delete without it);
   *  after-seal: the holder never opens again, the wipe continues */
  | { readonly status: 'resuming'; readonly step: 'wipe'; readonly phase: 'before-seal' | 'after-seal'; readonly lock: LockInfo | null }
  /** hint from the boot matrix: an interrupted setup was discarded, or the vault of the active identity is missing */
  | { readonly status: 'none'; readonly hint: 'setup-interrupted' | 'access-missing' | null }
  | ({ readonly status: 'locked' } & LockInfo)
  /** another tab holds the holder */
  | { readonly status: 'other-writer' }
  | {
      readonly status: 'unlocked'
      readonly anchorShort: string
      readonly protection: ProtectionMode
      readonly recovered: 'full' | 'keys-only' | null
      readonly termsAccepted: boolean
      /** biometrics available on this device now (for "change protection") */
      readonly biometric: BiometricKind | null
    }

/** How a contact's relationship is carried by the mediator (TRANSPORT.md "The VTI mediator"): in the
 *  routed form, in the fallback form, being set up; or why not: no delivery hint at first contact, no
 *  readable one for this carrier, its stored delivery state refused, the carrier refused direct delivery in
 *  the fallback form (RLTP-VTI-3120, kept across openings); `not-carried` without a known reason. */
export type CarriageMode = 'routed' | 'direct' | 'starting' | 'no-hint' | 'hint-unreadable' | 'ack-state-refused' | 'direct-refused' | 'not-carried'

export interface Connectivity {
  readonly network: 'online' | 'offline' | 'unknown'
  /** `idle`: a carrier is configured and has no relationship to carry yet */
  readonly carrier: 'connected' | 'connecting' | 'unreachable' | 'idle' | 'not-configured'
  /** own documents in the holder's custody, not yet taken by the carrier */
  readonly queued: number
  /** own documents the carrier took (routed) and the counterpart has not answered yet */
  readonly open: number
  /** by contact id: how its relationship is carried; a contact without an entry is not at this carrier */
  readonly carriage: Readonly<Record<string, CarriageMode>>
  readonly lastReceiveAt: number | null
  /** each open shared-connect invitation's own wire to the carrier, by connection id (absent: none open): whether
   *  that invitation can be answered through the carrier now */
  readonly invitations?: Readonly<Record<string, 'connected' | 'connecting' | 'unreachable'>>
  /** the last consistent bundle stays visible (architecture §3.1) */
  readonly projection: 'current' | 'behind'
  /** device clock below the high-water mark (architecture §3.4) */
  readonly clock: 'ok' | 'behind'
}

export interface Capabilities {
  readonly messaging: boolean
  readonly groupMessaging: boolean
  readonly report: boolean
  /** local: core documents still pass through (architecture §3.1) */
  readonly block: 'full' | 'local'
  readonly leaveGroup: boolean
  readonly vouchThresholdAboveOne: boolean
  readonly candidacyVisibility: boolean
  readonly introduce: 'later' | 'available'
  readonly push: boolean
}
// No DeviceSet and no multi-device switch: device management enters the port with E15.

/** An intent from the journal (architecture §3.4) as the UI sees it. No inputs, no secrets. */
export interface IntentView {
  readonly actId: ActId
  readonly command: CommandName
  /** e.g. 'c:…', 'g:…'; never an anchor */
  readonly target: string
  /** needs-confirmation: encounter act without evidence of its outcome; runs only after a renewed human confirmation */
  readonly state: 'journaled' | 'running' | 'outcome-unknown' | 'needs-confirmation' | 'partial' | 'expired'
  readonly since: number
  /** 'later' after the retry deadline */
  readonly retry: Availability
  /** only with needs-confirmation: what the human confirms again (card preview, no secrets) */
  readonly confirm?: { readonly kind: 'card'; readonly preview: CardPreview }
}

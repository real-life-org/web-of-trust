// The intent journal record (architecture §3.4): one per human gesture, in app-db `intents`, written
// before the first effect. Inputs are the canonical, frozen form the library hashes; secrets never
// go in. A finished intent keeps only its outcome.

import type { ActId, AppError, CardPreview, CommandName } from '../../port'

/** replay: settled by the command service from the library's act journal (holder.replay; only an act
 *  that never started runs); confirm-again: encounter acts, a known result is taken over, else the
 *  human confirms again (N3); discard: showCard, never run again */
export type IntentPolicy = 'replay' | 'confirm-again' | 'discard'

export type IntentState = 'journaled' | 'running' | 'outcome-unknown' | 'needs-confirmation' | 'partial' | 'expired' | 'done'

export interface IntentRecord {
  readonly actId: ActId
  readonly command: CommandName
  /** 'c:…', a decision id, …; never an anchor */
  readonly target: string
  readonly policy: IntentPolicy
  /** the dedupe key of the gesture (§3.4 step 1): while this record is open, the same gesture finds it
   *  again, also after a restart (review 421 R1-1) */
  readonly dedupe?: string
  readonly state: IntentState
  /** canonical inputs; removed when done */
  readonly input: Readonly<Record<string, unknown>> | null
  /** the act's time, journaled once and reused by every repeat (§2.7 rule 1) */
  readonly when: number
  readonly createdAt: number
  /** an ordered record's place in its contact's queue (CONTACT-ORDER.md "Queue"): greater than every
   *  open record of the contact when it was journaled; a timestamp alone would not tell two gestures
   *  of one millisecond apart. Records written before 3.0.4 have none and come first. */
  readonly seq?: number
  /** an ordered record: the contact's `joined` mark when the gesture was taken (the library's
   *  `ContactView.joined`), handed to the act as `ifJoined`: a lifting act is refused once an entry or a
   *  relationship was joined into the contact since (CONTACT-ORDER.md "A contact joined meanwhile").
   *  A record written without it (journaled before the mark existed) is run with no contact's mark: where
   *  it lifts, it is refused. */
  readonly joined?: string
  /** a send the app started on its own for a held draft (sendHeld), not a gesture of the composer */
  readonly auto?: true
  readonly attempts: number
  /** what the human confirms again (needs-confirmation only) */
  readonly preview?: CardPreview
  readonly outcome?: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: AppError }
  readonly finishedAt?: number
}

/** The library's retry horizon by default. An open record is settled through the library's act journal
 *  (holder.replay) until one day before its retention, max(P90D, horizon) (session.ts). */
export const RETRY_HORIZON_MS = 7 * 86_400_000
/** finished entries are dropped after seven days (§3.4 step 4) */
export const DONE_RETENTION_MS = 7 * 86_400_000

export const isOpen = (r: IntentRecord): boolean => r.state !== 'done' && r.state !== 'expired'

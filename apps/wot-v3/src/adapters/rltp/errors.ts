// Core refusals → port errors (architecture §2.6). One table over the complete ActError union of
// the pinned library (0.40.0): a new code in a library update is a type error here, not a silent fallback.
// Library code and rule reference go only into the diagnostic store; the port error carries the
// DiagnosticId (wiring follows with the runtime).

import type { ActError } from '@real-life/trust-protocol'
import type { AppError, RefusalCode } from '../../port'

type Mapped = { readonly refused: RefusalCode } | { readonly bug: true }

const r = (code: RefusalCode): Mapped => ({ refused: code })
const BUG: Mapped = { bug: true }
const GENERIC = r('not-possible-yet')

export const ACT_ERRORS = {
  'card-invalid': r('card-invalid'),
  'already-scanned': r('already-scanned'),
  'gate-expired': r('code-expired'),
  'gate-future': r('code-expired'),
  'stale-issuance': r('code-expired'),
  'consumed-challenge': r('code-used'),
  'card-mismatch': r('code-used'),
  'no-record': r('nothing-to-counter'),
  'already-issued': r('already-done'),
  'unknown-prompt': r('decision-gone'),
  'prompt-expired': r('decision-expired'),
  'already-given': r('already-done'),
  'in-flight': r('in-flight'),
  'actid-conflict': BUG,
  'actid-missing': BUG,
  // the app draws N fresh (32 bytes CSPRNG) and journals it with the act: a refusal is a bug of the app
  'carrier-nonce-invalid': BUG,
  'log-missing': BUG,
  'unknown-group': r('unknown-group'),
  'no-evidence': r('not-possible-yet'),
  'own-admission': r('not-possible-yet'),
  'threshold-unsupported': r('not-possible-yet'),
  'profile-invalid': r('profile-invalid'),
  'unknown-contact': r('unknown-contact'),
  'bad-name': r('name-invalid'),
  // the app renames a contact through the contact and an enactment only once complete
  'has-contact': BUG,
  'not-complete': BUG,
  // a lifting gesture whose contact was joined with another since it was taken: overtaken, not run
  'contact-joined': r('superseded'),
  // Message Tasks 0.2 (since lib 0.5.0): the app keeps an unsent message on these (PR messages)
  blocked: r('contact-blocked'),
  'not-ready': r('not-ready'),
  'message-invalid': r('message-invalid'),
  // the rest: generic "not possible yet"
  'no-own-channel': GENERIC,
  'tuple-deactivated': GENERIC,
  'scope-exhausted': GENERIC,
  'no-community': GENERIC,
  // the personal community is founded by the session itself (lib 0.11.0), never by a command
  'already-founded': GENERIC,
  'personal-community': GENERIC,
  'unknown-digest': GENERIC,
  'not-mergeable': GENERIC,
  'device-name-invalid': GENERIC,
  'device-name-held': GENERIC,
  'device-name-revoked': GENERIC,
  'unknown-device': GENERIC,
  'log-behind': GENERIC,
  'log-diverged': GENERIC,
  'log-failure': GENERIC,
  'unknown-act': GENERIC,
  'no-declaration': GENERIC,
  // Access 0.58 stage 1 (lib 0.13.0): the group log's bounds
  'not-yet-canonical': GENERIC,
  oversize: GENERIC,
  // shared-connect on the holder (lib 0.16.0): a link is a code like a card, an enactment once
  // answered is a used code
  'link-invalid': r('card-invalid'),
  'enactment-unknown': GENERIC,
  'enactment-closed': r('code-used'),
  // the back-code of shared-connect without a carrier (lib 0.22.0)
  'no-card': r('no-card'),
  'code-too-long': r('code-too-long'),
  'not-pending': r('decision-gone'),
  concurrent: GENERIC,
  // the app's KeyProvider implements sharedConnectMessaging: a refusal is a bug of the app
  'keys-missing': BUG,
  // trust toward a shared-connect contact the two sides did not meet (A3)
  'not-met': r('not-met'),
  // the engine's own prefix for gated acts (lib 0.33.0): the app mints no act id under it
  'actid-reserved': BUG,
  // the login at services (lib 0.33.0 and later): its acts run through holder.login, whose answers the
  // adapter maps by itself (login.ts); none of these reaches a command of the app
  'actid-foreign': GENERIC,
  'outside-window': GENERIC,
  'profile-changed': GENERIC,
  'service-newer': GENERIC,
  'service-moved': GENERIC,
  'service-deactivated': GENERIC,
  'service-unknown': GENERIC,
  // lib 0.50: taking the records of the own devices (own.take, experimental); the app does not call that act
  // yet, so its refusal here is a bug
  'own-too-many': BUG,
  // lib 0.50: a departure refused while the state keeps the recognition register; no act the app runs
  // writes that register (only a testing command does), and the app does not depart, so it is a bug here
  'recognition-held': BUG,
} as const satisfies Record<ActError, Mapped>

/** Refusals that say "not now", not "no": the library could not write its own log, or this device's
 *  log is behind another's. An ordered record refused so stays open with its planned recovery; every
 *  other refusal is final and finishes the record (CONTACT-ORDER.md "Failures"). */
export const TRANSIENT_REFUSALS: ReadonlySet<ActError> = new Set<ActError>(['log-failure', 'log-behind'])

export function mapActError(code: ActError): AppError {
  const m: Mapped = ACT_ERRORS[code]
  return 'bug' in m ? { kind: 'bug', message: `core refused with ${code}` } : { kind: 'refused', code: m.refused }
}

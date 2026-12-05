// Login at a service (EXPERIMENTAL): what the surface gets of a request a service showed, and of the
// answers to opening it and to deciding it. The request itself (what was checked, where the answer
// goes) stays in the adapter: the surface holds an `id` and what it may show.
//
// Every answer says what is known, and no more. Four things are kept apart after a decision: nothing
// was decided (`undecided`); the decision stands and the service replied (`replied`); the decision
// stands and the reply is missing (`unconfirmed`), or nothing was sent (`unsent`), or whether
// anything was sent is not known (`sent-unknown`); and whether the decision stands is not known
// (`unknown-commit`).

/** A request as the page may show it: the service's host as verified from its log, the end of the
 *  attempt, and the name and picture of the own profile a confirmation gives the service unless the
 *  person turns them off. */
export interface LoginRequestView {
  /** the adapter's handle for this opening; good for one decision, and only while the session lives */
  readonly id: string
  readonly host: string
  readonly expiresAt: number
  readonly profile: { readonly name?: string; readonly picture?: string }
}

/** Why a link did not open as a request. None of these names a verified service. */
export type LoginOpenRefusal =
  /** the app is locked */
  | 'closed'
  | 'link-invalid'
  | 'log-unavailable'
  | 'service-invalid'
  | 'service-unsupported'
  | 'service-newer'
  | 'service-moved'
  | 'service-deactivated'
  | 'request-unavailable'
  | 'request-invalid'
  | 'method-unsupported'
  | 'request-decided'
  | 'request-blocked'
  | 'outside-window'

export type LoginOpened =
  | { readonly kind: 'request'; readonly request: LoginRequestView }
  | { readonly kind: 'refused'; readonly reason: LoginOpenRefusal }
  /** a write of the opening (a service now deactivated is kept as that) has an unknown outcome */
  | { readonly kind: 'unknown-commit' }
  /** anything else that went wrong on this device; nothing is known beyond that */
  | { readonly kind: 'local-error' }

/** Why a decision was not taken: nothing was written and nothing sent. */
export type LoginUndecided =
  /** the id names no open request (decided through it before, released, another session) */
  | 'unknown-request'
  /** the app was locked before the decision */
  | 'closed'
  | 'request-decided'
  | 'request-blocked'
  | 'service-newer'
  | 'service-moved'
  | 'service-deactivated'
  | 'outside-window'
  | 'profile-changed'
  | 'keys-missing'

/** The service's verdict on the person's log, where its refusal (400) gave one. */
export type LoginVerdict = 'stale' | 'contested' | 'invalid' | 'unsupported'

export type LoginAnswer =
  | { readonly kind: 'undecided'; readonly code: LoginUndecided }
  /** decided and sent, and the service answered: its status; for a 200 the way back where it gave one
   *  on its own origin; for a 400 its verdict where it gave one */
  | { readonly kind: 'replied'; readonly status: number; readonly returnTo?: string; readonly verdict?: LoginVerdict }
  /** decided and sent; the service's answer did not arrive */
  | { readonly kind: 'unconfirmed' }
  /** decided; nothing was sent */
  | { readonly kind: 'unsent'; readonly why: 'window' | 'clock' | 'closed' | 'nothing-to-send' }
  /** decided (by this call or an earlier one); whether anything was sent is not known here */
  | { readonly kind: 'sent-unknown' }
  /** whether the decision was written is not known; this call sent nothing */
  | { readonly kind: 'unknown-commit' }
  | { readonly kind: 'local-error' }

/** A service the device holds an identifier for. Not "logged in": the first confirmation may never
 *  have arrived. */
export interface LoginServiceView {
  readonly host: string
  readonly deactivated: boolean
}

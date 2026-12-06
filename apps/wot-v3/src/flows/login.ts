// Login at a service (EXPERIMENTAL; port/login.ts). A page reached by a login link (the app link
// `…/a#client_id=…&request_uri=…`, the verify page's scanner or its manual entry). It opens the link
// once (the library fetches and verifies the service's log and its request), names the service by the
// host that was verified, shows which of the own name and picture go along, and decides the request
// when the person says yes or no. For a same-device request the service's way back is opened in the
// browser.
//
// The machine keeps the decision: every state after the sending carries whether the person confirmed or
// declined, and no answer leads to "accepted" by itself. Only a confirmation the service answered with
// 200 is one. What is not known stays apart in three states with their own way on: whether the decision
// was written (`unknown-commit`: open the link again), and whether the service heard of a decision that
// stands (`unconfirmed`, `decided-before`: look at the service). Nothing is sent twice: a request is
// decided once, and no state after `sending` leads back into it.
//
// The machine releases nothing: which opened request is still wanted follows from its state alone (the
// one a state shows, and the one an opening still waits for), and the runner of the page lets every
// other one go (hooks/login.ts).

import type { LoginAnswer, LoginOpened, LoginOpenRefusal, LoginRequestView, LoginUndecided, LoginVerdict } from '../port'
import { isResult, stay, type CancelPolicy, type Effect, type Machine, type ResultEvent, type Row, type Step } from './machine'

export type LoginChoice = 'confirm' | 'decline'

/** which of name and picture a confirmation gives; both stated, always */
export interface LoginGive {
  readonly name: boolean
  readonly picture: boolean
}

/** why the link did not open as a request: the library's reason, or what went wrong on this device */
export type LoginUnopened = LoginOpenRefusal | 'unknown-commit' | 'local-error'

interface Decided {
  readonly run: number
  readonly request: LoginRequestView
  readonly choice: LoginChoice
  readonly give: LoginGive
}

export type LoginState =
  /** `changed`: the request is opened again because the own profile changed after it was shown */
  | { readonly name: 'opening'; readonly run: number; readonly raw: string; readonly changed: boolean }
  | { readonly name: 'unopened'; readonly run: number; readonly raw: string; readonly reason: LoginUnopened }
  | { readonly name: 'review'; readonly run: number; readonly raw: string; readonly request: LoginRequestView; readonly changed: boolean }
  | (Decided & { readonly name: 'sending'; readonly raw: string })
  /** the service answered a confirmation with 200 and a way back: the browser is being opened */
  | (Decided & { readonly name: 'returning'; readonly url: string })
  /** the service answered a confirmation with 200. `returned`: whether the browser could be opened;
   *  `url`: the way back, offered again as a tap of the person's own */
  | (Decided & { readonly name: 'accepted'; readonly returned: 'none' | 'opened' | 'failed'; readonly url?: string })
  /** the service answered a refusal of the person with 200 */
  | (Decided & { readonly name: 'declined' })
  /** the service answered, and not with 200 */
  | (Decided & { readonly name: 'answered'; readonly status: number; readonly verdict?: LoginVerdict })
  /** decided and sent; the service's answer is missing */
  | (Decided & { readonly name: 'unconfirmed' })
  /** decided; nothing was sent */
  | (Decided & { readonly name: 'decided-unsent'; readonly why: 'window' | 'clock' | 'closed' | 'nothing-to-send' })
  /** decided, now or before; whether anything was sent is not known */
  | (Decided & { readonly name: 'decided-before' })
  /** nothing was written and nothing sent */
  | (Decided & { readonly name: 'undecided'; readonly raw: string; readonly code: Exclude<LoginUndecided, 'profile-changed'> })
  /** whether the decision was written is not known; this try sent nothing */
  | (Decided & { readonly name: 'unknown-commit'; readonly raw: string })
  /** something went wrong on this device; nothing is known about writing or sending */
  | (Decided & { readonly name: 'local-error'; readonly raw: string })
  | { readonly name: 'exit'; readonly run: number }

export type LoginEvent =
  | { readonly type: 'confirm'; readonly give: LoginGive }
  | { readonly type: 'decline' }
  /** leave the page; before a decision the request stays open */
  | { readonly type: 'back' }
  | { readonly type: 'done' }
  /** open the same link again */
  | { readonly type: 'retry' }
  /** same-device: open the service's way back again, by the person's own tap */
  | { readonly type: 'return' }

export type LoginEffect =
  | ({ readonly id: 'login.open'; readonly raw: string } & Effect)
  | ({ readonly id: 'login.confirm'; readonly request: string; readonly give: LoginGive } & Effect)
  | ({ readonly id: 'login.cancel'; readonly request: string } & Effect)
  | ({ readonly id: 'login.browser'; readonly url: string } & Effect)

const row = (id: string, event: string, to: string, cancel: CancelPolicy, resume: string, extra: { guard?: string; effects?: readonly string[] } = {}): Row => ({
  id,
  from: id.split('.')[0] ?? '',
  event,
  to,
  cancel,
  resume,
  ...extra,
})

const OPEN = 'nothing decided: the link opens again'
const KEPT = 'the library holds the decision in its journal; the page is gone, the link does not open the request again'
const UNSURE = 'the decision is in the library’s journal or not; the link says which when it is opened again'

export const LOGIN_TABLE: readonly Row[] = [
  row('opening.result.request', 'result login.open', 'review', 'free', OPEN, { guard: 'the library opened the request' }),
  row('opening.result.refused', 'result login.open', 'unopened{reason}', 'free', OPEN, { guard: 'the library refused, with its reason' }),
  row('opening.result.unknown', 'result login.open', 'unopened{unknown-commit}', 'free', OPEN, { guard: 'a write of the opening has an unknown outcome' }),
  row('opening.result.error', 'result login.open', 'unopened{local-error}', 'free', OPEN, { guard: 'anything else' }),
  row('opening.back', 'back', 'exit', 'free', OPEN),
  row('unopened.retry', 'retry', 'opening', 'free', OPEN, { guard: 'a reason another try can change', effects: ['login.open'] }),
  row('unopened.back', 'back | done', 'exit', 'free', OPEN),
  row('review.confirm', 'confirm', 'sending{confirm, give}', 'after-effect', UNSURE, { effects: ['login.confirm'] }),
  row('review.decline', 'decline', 'sending{decline}', 'after-effect', UNSURE, { effects: ['login.cancel'] }),
  row('review.back', 'back', 'exit', 'free', OPEN),
  row('sending.result.accepted', 'result login.confirm', 'accepted{returned: none}', 'free', KEPT, { guard: 'confirmed, sent, status 200, no way back' }),
  row('sending.result.return', 'result login.confirm', 'returning', 'free', KEPT, { guard: 'confirmed, sent, status 200, a way back', effects: ['login.browser'] }),
  row('sending.result.declined', 'result login.cancel', 'declined', 'free', KEPT, { guard: 'declined, sent, status 200 (a way back is never opened)' }),
  row('sending.result.answered', 'result login.confirm | login.cancel', 'answered{status, verdict}', 'free', KEPT, { guard: 'sent, any other status' }),
  row('sending.result.unconfirmed', 'result login.confirm | login.cancel', 'unconfirmed', 'free', KEPT, { guard: 'sent, no answer arrived' }),
  row('sending.result.unsent', 'result login.confirm | login.cancel', 'decided-unsent{why}', 'free', KEPT, { guard: 'decided, not sent' }),
  row('sending.result.before', 'result login.confirm | login.cancel', 'decided-before', 'free', KEPT, { guard: 'decided now or before, the sending unknown' }),
  row('sending.result.changed', 'result login.confirm | login.cancel', 'opening{changed}', 'free', OPEN, { guard: 'profile-changed: nothing written, nothing sent', effects: ['login.open'] }),
  row('sending.result.undecided', 'result login.confirm | login.cancel', 'undecided{code}', 'free', OPEN, { guard: 'refused: nothing written, nothing sent' }),
  row('sending.result.unknown', 'result login.confirm | login.cancel', 'unknown-commit', 'free', UNSURE, { guard: 'the commit has an unknown outcome' }),
  row('sending.result.error', 'result login.confirm | login.cancel', 'local-error', 'free', UNSURE, { guard: 'anything else' }),
  row('sending.back', 'back', 'exit', 'free', UNSURE),
  row('returning.result', 'result login.browser', 'accepted{returned: opened | failed, url}', 'free', KEPT),
  row('returning.back', 'back', 'exit', 'free', KEPT),
  row('accepted.return', 'return', 'returning', 'free', KEPT, { guard: 'same-device: a way back', effects: ['login.browser'] }),
  row('accepted.done', 'done | back', 'exit', 'free', KEPT),
  row('declined.done', 'done | back', 'exit', 'free', KEPT),
  row('answered.done', 'done | back', 'exit', 'free', KEPT),
  row('unconfirmed.done', 'done | back', 'exit', 'free', KEPT),
  row('decided-unsent.done', 'done | back', 'exit', 'free', KEPT),
  row('decided-before.done', 'done | back', 'exit', 'free', KEPT),
  row('undecided.retry', 'retry', 'opening', 'free', OPEN, { guard: 'the request was no longer held, or the app was locked', effects: ['login.open'] }),
  row('undecided.done', 'done | back', 'exit', 'free', OPEN),
  row('unknown-commit.retry', 'retry', 'opening', 'free', UNSURE, { effects: ['login.open'] }),
  row('unknown-commit.done', 'done | back', 'exit', 'free', UNSURE),
  row('local-error.retry', 'retry', 'opening', 'free', UNSURE, { effects: ['login.open'] }),
  row('local-error.done', 'done | back', 'exit', 'free', UNSURE),
]

export const LOGIN_STATES = [
  'opening',
  'unopened',
  'review',
  'sending',
  'returning',
  'accepted',
  'declined',
  'answered',
  'unconfirmed',
  'decided-unsent',
  'decided-before',
  'undecided',
  'unknown-commit',
  'local-error',
  'exit',
] as const satisfies readonly LoginState['name'][]

/** the reasons another try of the same link can change: the service or the request could not be
 *  fetched, the app was locked, or this device did not get through */
const RETRY_UNOPENED: readonly LoginUnopened[] = ['closed', 'log-unavailable', 'request-unavailable', 'unknown-commit', 'local-error']
const RETRY_UNDECIDED: readonly LoginUndecided[] = ['unknown-request', 'closed']
const REFUSALS: readonly LoginOpenRefusal[] = [
  'closed',
  'link-invalid',
  'log-unavailable',
  'service-invalid',
  'service-unsupported',
  'service-newer',
  'service-moved',
  'service-deactivated',
  'request-unavailable',
  'request-invalid',
  'method-unsupported',
  'request-decided',
  'request-blocked',
  'outside-window',
]
const UNDECIDED: readonly LoginUndecided[] = ['unknown-request', 'closed', 'request-decided', 'request-blocked', 'service-newer', 'service-moved', 'service-deactivated', 'outside-window', 'profile-changed', 'keys-missing']
const VERDICTS: readonly LoginVerdict[] = ['stale', 'contested', 'invalid', 'unsupported']
const UNSENT = ['window', 'clock', 'closed', 'nothing-to-send'] as const

/** Whether the page offers to open the link again from this state. */
export function loginCanRetry(s: LoginState): boolean {
  if (s.name === 'unopened') return RETRY_UNOPENED.includes(s.reason)
  if (s.name === 'undecided') return RETRY_UNDECIDED.includes(s.code)
  return s.name === 'unknown-commit' || s.name === 'local-error'
}

/** What a confirmation gives of the request's profile under a choice of the person: the page shows
 *  this, before the decision and after it. */
export function loginShared(request: LoginRequestView, give: LoginGive): { readonly name?: string; readonly picture?: string } {
  return {
    ...(give.name && request.profile.name !== undefined ? { name: request.profile.name } : {}),
    ...(give.picture && request.profile.picture !== undefined ? { picture: request.profile.picture } : {}),
  }
}

/** Whether the page still needs an opened request it holds under `id`: the one the request page shows,
 *  the one a decision under way is about, and whatever an opening that still waits is answered with.
 *  Everything else is let go (hooks/login.ts). The page does not guess whether the adapter took a
 *  request with a decision: it lets go of it once the decision is answered, which the adapter takes as
 *  nothing where the request is gone already. */
export function loginNeeds(s: LoginState, id: string): boolean {
  return s.name === 'opening' || ((s.name === 'review' || s.name === 'sending') && s.request.id === id)
}

type S = LoginState
type E = LoginEvent | ResultEvent
type Out = Step<S, LoginEffect>

const go = (state: S, row: string): Out => ({ state, effects: [], row })
const record = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null)

/** The request of an opening as the port gave it, where it is one the page can show. */
function requestOf(v: unknown): LoginRequestView | null {
  const r = record(v)
  const p = record(r?.profile)
  if (!r || !p || typeof r.id !== 'string' || r.id === '' || typeof r.host !== 'string' || r.host === '' || typeof r.expiresAt !== 'number') return null
  return {
    id: r.id,
    host: r.host,
    expiresAt: r.expiresAt,
    profile: { ...(typeof p.name === 'string' ? { name: p.name } : {}), ...(typeof p.picture === 'string' ? { picture: p.picture } : {}) },
  }
}

const NOTHING: LoginGive = { name: false, picture: false }

/** The page's first step for a link: the one opening of it. */
export function loginStart(raw: string): Out {
  return { state: { name: 'opening', run: 0, raw, changed: false }, effects: [{ id: 'login.open', run: 0, raw }], row: null }
}

export function loginMachine(): Machine<S, LoginEvent, LoginEffect> {
  const open = (s: S, raw: string, changed: boolean, rowId: string): Out => {
    const run = s.run + 1
    return { state: { name: 'opening', run, raw, changed }, effects: [{ id: 'login.open', run, raw }], row: rowId }
  }
  // a new run: an effect of the state that was left and has not started yet (a decision, a browser to
  // open) does not start any more, and what is under way reaches nothing
  const exit = (s: S, rowId: string): Out => ({ state: { name: 'exit', run: s.run + 1 }, effects: [], row: rowId })

  const opened = (s: Extract<S, { name: 'opening' }>, e: ResultEvent): Out => {
    const o = (e.result.ok ? record(e.result.value) : null) as (Partial<LoginOpened> & Record<string, unknown>) | null
    if (o?.kind === 'request') {
      const request = requestOf(o.request)
      if (request) return go({ name: 'review', run: s.run, raw: s.raw, request, changed: s.changed }, 'opening.result.request')
    }
    const refusal = o?.kind === 'refused' ? REFUSALS.find((r) => r === o.reason) : undefined
    if (refusal) return go({ name: 'unopened', run: s.run, raw: s.raw, reason: refusal }, 'opening.result.refused')
    if (o?.kind === 'unknown-commit') return go({ name: 'unopened', run: s.run, raw: s.raw, reason: 'unknown-commit' }, 'opening.result.unknown')
    return go({ name: 'unopened', run: s.run, raw: s.raw, reason: 'local-error' }, 'opening.result.error')
  }

  const answered = (s: Extract<S, { name: 'sending' }>, e: ResultEvent): Out => {
    const d: Decided = { run: s.run, request: s.request, choice: s.choice, give: s.give }
    const a = (e.result.ok ? record(e.result.value) : null) as (Partial<Record<keyof Extract<LoginAnswer, { kind: 'replied' }> | 'code' | 'why', unknown>> & { kind?: unknown }) | null
    const error = (): Out => go({ ...d, name: 'local-error', raw: s.raw }, 'sending.result.error')
    switch (a?.kind) {
      case 'replied': {
        if (typeof a.status !== 'number') return error()
        if (a.status === 200) {
          if (s.choice === 'decline') return go({ ...d, name: 'declined' }, 'sending.result.declined')
          if (typeof a.returnTo === 'string' && a.returnTo !== '') {
            const run = s.run + 1
            return { state: { ...d, run, name: 'returning', url: a.returnTo }, effects: [{ id: 'login.browser', run, url: a.returnTo }], row: 'sending.result.return' }
          }
          return go({ ...d, name: 'accepted', returned: 'none' }, 'sending.result.accepted')
        }
        // a verdict is the service's word on the log a confirmation sent; a refusal of the person sent none
        const verdict = a.status === 400 && s.choice === 'confirm' ? VERDICTS.find((v) => v === a.verdict) : undefined
        return go({ ...d, name: 'answered', status: a.status, ...(verdict ? { verdict } : {}) }, 'sending.result.answered')
      }
      case 'unconfirmed':
        return go({ ...d, name: 'unconfirmed' }, 'sending.result.unconfirmed')
      case 'unsent':
        return go({ ...d, name: 'decided-unsent', why: UNSENT.find((w) => w === a.why) ?? 'nothing-to-send' }, 'sending.result.unsent')
      case 'sent-unknown':
        return go({ ...d, name: 'decided-before' }, 'sending.result.before')
      case 'undecided': {
        const code = UNDECIDED.find((c) => c === a.code)
        if (code === undefined) return error()
        // what would be given is not what was shown: the request is opened again and asked again
        if (code === 'profile-changed') return open(s, s.raw, true, 'sending.result.changed')
        return go({ ...d, name: 'undecided', raw: s.raw, code }, 'sending.result.undecided')
      }
      case 'unknown-commit':
        return go({ ...d, name: 'unknown-commit', raw: s.raw }, 'sending.result.unknown')
      default:
        return error()
    }
  }

  const transition = (s: S, e: E): Out => {
    const leaves = e.type === 'done' || e.type === 'back'
    switch (s.name) {
      case 'opening':
        if (isResult(e, s.run, 'login.open')) return opened(s, e)
        if (e.type === 'back') return exit(s, 'opening.back')
        return stay(s)
      case 'unopened':
        if (e.type === 'retry' && loginCanRetry(s)) return open(s, s.raw, false, 'unopened.retry')
        if (leaves) return exit(s, 'unopened.back')
        return stay(s)
      case 'review': {
        if (e.type === 'confirm') {
          const run = s.run + 1
          const give: LoginGive = { name: e.give.name === true, picture: e.give.picture === true }
          return {
            state: { name: 'sending', run, raw: s.raw, request: s.request, choice: 'confirm', give },
            effects: [{ id: 'login.confirm', run, request: s.request.id, give }],
            row: 'review.confirm',
          }
        }
        if (e.type === 'decline') {
          const run = s.run + 1
          return { state: { name: 'sending', run, raw: s.raw, request: s.request, choice: 'decline', give: NOTHING }, effects: [{ id: 'login.cancel', run, request: s.request.id }], row: 'review.decline' }
        }
        if (e.type === 'back') return exit(s, 'review.back')
        return stay(s)
      }
      case 'sending':
        if (isResult(e, s.run, s.choice === 'confirm' ? 'login.confirm' : 'login.cancel')) return answered(s, e)
        if (e.type === 'back') return exit(s, 'sending.back')
        return stay(s)
      case 'returning':
        if (isResult(e, s.run, 'login.browser')) {
          const { request, choice, give, url } = s
          return go({ name: 'accepted', run: s.run, request, choice, give, returned: e.result.ok ? 'opened' : 'failed', url }, 'returning.result')
        }
        if (e.type === 'back') return exit(s, 'returning.back')
        return stay(s)
      case 'accepted':
        if (e.type === 'return' && s.url) {
          const run = s.run + 1
          const { request, choice, give, url } = s
          return { state: { name: 'returning', run, request, choice, give, url }, effects: [{ id: 'login.browser', run, url }], row: 'accepted.return' }
        }
        if (leaves) return exit(s, 'accepted.done')
        return stay(s)
      case 'declined':
      case 'answered':
      case 'unconfirmed':
      case 'decided-unsent':
      case 'decided-before':
        if (leaves) return exit(s, `${s.name}.done`)
        return stay(s)
      case 'undecided':
      case 'unknown-commit':
      case 'local-error':
        if (e.type === 'retry' && loginCanRetry(s)) return open(s, s.raw, false, `${s.name}.retry`)
        if (leaves) return exit(s, `${s.name}.done`)
        return stay(s)
      case 'exit':
        return stay(s)
    }
  }
  return { name: 'login', table: LOGIN_TABLE, transition, sensitive: () => false }
}

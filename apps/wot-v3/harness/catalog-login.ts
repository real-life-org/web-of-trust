// Screen catalog of the login at services (architecture §7.2 "Darstellung"): every state of the login
// machine with a set state. The service and the profile are public sample values.
import type { FlowOverride } from '../src/app/flow-override'
import type { LoginState } from '../src/flows/login'
import type { LoginRequestView } from '../src/port'

const RAW = 'https://web-of-trust.de/a#client_id=decentralized_identifier%3Adid%3Awebvh%3AQmSample%3Aforum.example&request_uri=https%3A%2F%2Fforum.example%2Flogin%2Frequest%2Fsample'
const request: LoginRequestView = { id: 'catalog', host: 'forum.example', expiresAt: Date.parse('2026-12-05T10:05:00Z'), profile: { name: 'Ada Lovelace' } }
const BOTH = { name: true, picture: true }
const yes = { run: 1, request, choice: 'confirm', give: BOTH } as const
const no = { run: 1, request, choice: 'decline', give: { name: false, picture: false } } as const
const BACK = 'https://forum.example/login/return?response_code=sample'

const S: Record<string, LoginState> = {
  opening: { name: 'opening', run: 0, raw: RAW, changed: false },
  'unopened-link': { name: 'unopened', run: 0, raw: RAW, reason: 'link-invalid' },
  'unopened-log': { name: 'unopened', run: 0, raw: RAW, reason: 'log-unavailable' },
  'unopened-moved': { name: 'unopened', run: 0, raw: RAW, reason: 'service-moved' },
  review: { name: 'review', run: 0, raw: RAW, request, changed: false },
  'review-changed': { name: 'review', run: 2, raw: RAW, request, changed: true },
  'review-bare': { name: 'review', run: 0, raw: RAW, request: { ...request, profile: {} }, changed: false },
  sending: { ...yes, name: 'sending', raw: RAW },
  returning: { ...yes, name: 'returning', url: BACK },
  accepted: { ...yes, name: 'accepted', returned: 'none' },
  'accepted-opened': { ...yes, name: 'accepted', returned: 'opened', url: BACK },
  'accepted-blocked': { ...yes, name: 'accepted', returned: 'failed', url: BACK },
  declined: { ...no, name: 'declined' },
  answered: { ...yes, name: 'answered', status: 400 },
  'answered-stale': { ...yes, name: 'answered', status: 400, verdict: 'stale' },
  'answered-contested': { ...yes, name: 'answered', status: 400, verdict: 'contested' },
  'answered-other': { ...yes, name: 'answered', status: 500 },
  'answered-decline': { ...no, name: 'answered', status: 400 },
  unconfirmed: { ...yes, name: 'unconfirmed' },
  'unconfirmed-decline': { ...no, name: 'unconfirmed' },
  'decided-unsent': { ...yes, name: 'decided-unsent', why: 'window' },
  'decided-before': { ...yes, name: 'decided-before' },
  undecided: { ...yes, name: 'undecided', raw: RAW, code: 'outside-window' },
  'undecided-request': { ...yes, name: 'undecided', raw: RAW, code: 'unknown-request' },
  'unknown-commit': { ...yes, name: 'unknown-commit', raw: RAW },
  'local-error': { ...yes, name: 'local-error', raw: RAW },
}

/** every state of the machine except `exit` has an entry (checked by tests/login-catalog.test.tsx) */
export const LOGIN_CATALOG_STATES: readonly LoginState['name'][] = Object.values(S).map((s) => s.name)

export const LOGIN_CATALOG: readonly { readonly id: string; readonly override: FlowOverride }[] = Object.entries(S).map(([id, state]) => ({ id: `login-${id}`, override: { flow: 'login', state } as FlowOverride }))

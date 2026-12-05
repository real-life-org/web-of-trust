// Login at a service (EXPERIMENTAL, port/login.ts) over the library's `holder.login`. The adapter
// builds nothing by itself: no token, no POST, no check of an address. It keeps the library's handle
// of an opened request in a table under an id of its own, hands the surface that id with what it may
// show, and maps each answer and each throw of the library to what the surface is told.
//
// One id is good for one decision: `confirm` and `cancel` take the handle out of the table before
// they call the library, so a second call under the same id finds nothing (a double tap, a late
// event). The library decides an attempt once per store whatever the table holds.
import { InfraError } from '@real-life/trust-protocol'
import type { HolderLogin, LoginDecision, LoginRequest, LoginView, Opened, OpenRefusal } from '@real-life/trust-protocol'
import { fetchSend, limitedTransport, type Transport } from '@real-life/trust-protocol/login'
import type { LoginAnswer, LoginOpened, LoginOpenRefusal, LoginServiceView, LoginUndecided, LoginVerdict } from '../../port'
import { GateClosedError } from './gate'

/** The way to a service: the platform's fetch under the library's rules (no redirect followed, no
 *  credentials, sizes and time capped). `fetch` is read at each exchange, never kept. */
export const loginTransport = (): Transport => limitedTransport(fetchSend((input, init) => fetch(input, init)))

/** opened requests held at once; the oldest goes first (a page releases its own when it leaves) */
export const LOGIN_HELD_MAX = 8

const OPEN_REFUSALS = {
  closed: 'closed',
  'link-invalid': 'link-invalid',
  'log-unavailable': 'log-unavailable',
  'service-invalid': 'service-invalid',
  'service-unsupported': 'service-unsupported',
  'service-newer': 'service-newer',
  'service-moved': 'service-moved',
  'service-deactivated': 'service-deactivated',
  'request-unavailable': 'request-unavailable',
  'request-invalid': 'request-invalid',
  'method-unsupported': 'method-unsupported',
  'request-decided': 'request-decided',
  'request-blocked': 'request-blocked',
  'outside-window': 'outside-window',
} as const satisfies Record<OpenRefusal, LoginOpenRefusal>

const UNDECIDED = {
  'unknown-request': 'unknown-request',
  'request-decided': 'request-decided',
  'request-blocked': 'request-blocked',
  'service-newer': 'service-newer',
  'service-moved': 'service-moved',
  'service-deactivated': 'service-deactivated',
  'outside-window': 'outside-window',
  'profile-changed': 'profile-changed',
  'keys-missing': 'keys-missing',
} as const satisfies Record<Extract<LoginDecision, { ok: false }>['code'], LoginUndecided>

const VERDICTS: readonly LoginVerdict[] = ['stale', 'contested', 'invalid', 'unsupported']
const UNSENT = ['window', 'clock', 'closed', 'nothing-to-send'] as const

const has = <T extends object>(table: T, key: unknown): key is keyof T => typeof key === 'string' && Object.hasOwn(table, key)

/** the app is locked: the write gate took no call, or the holder closed before the step */
const isClosed = (e: unknown): boolean =>
  e instanceof GateClosedError || (e instanceof InfraError && e.code === 'closed') || (e instanceof Error && e.name === 'StoreSealedError')
const isUnknownCommit = (e: unknown): boolean => e instanceof InfraError && e.code === 'unknown-commit-outcome'

/** What the library answered to `open`, without the handle. */
export function openedOf(o: Opened, id: string): LoginOpened {
  if (o.ok) {
    const { host, expiresAt, profile } = o.request
    return {
      kind: 'request',
      request: {
        id,
        host,
        expiresAt,
        profile: { ...(profile.name !== undefined ? { name: profile.name } : {}), ...(profile.picture !== undefined ? { picture: profile.picture } : {}) },
      },
    }
  }
  return has(OPEN_REFUSALS, o.reason) ? { kind: 'refused', reason: OPEN_REFUSALS[o.reason] } : { kind: 'local-error' }
}

/** What the library answered to a decision. A decision repeated (`before`) sent nothing in this call,
 *  whatever the earlier one did. A way back is handed on for a 200 alone, a verdict for a 400 alone. */
export function answerOf(d: LoginDecision): LoginAnswer {
  if (!d.ok) return has(UNDECIDED, d.code) ? { kind: 'undecided', code: UNDECIDED[d.code] } : { kind: 'local-error' }
  if (d.decided !== 'now') return { kind: 'sent-unknown' }
  const sent = d.sent
  if (sent.state === 'unknown') return { kind: 'sent-unknown' }
  if (sent.state === 'not-sent') {
    const why = UNSENT.find((w) => w === sent.why)
    return { kind: 'unsent', why: why ?? 'nothing-to-send' }
  }
  if (sent.state !== 'started') return { kind: 'local-error' }
  const reply = sent.reply
  if ('error' in reply) return { kind: 'unconfirmed' }
  const verdict = reply.status === 400 ? VERDICTS.find((v) => v === reply.didLogResult) : undefined
  return {
    kind: 'replied',
    status: reply.status,
    ...(reply.status === 200 && typeof reply.returnTo === 'string' ? { returnTo: reply.returnTo } : {}),
    ...(verdict ? { verdict } : {}),
  }
}

export interface LoginDesk {
  open(raw: string): Promise<LoginOpened>
  confirm(id: string, give: { readonly name: boolean; readonly picture: boolean }): Promise<LoginAnswer>
  cancel(id: string): Promise<LoginAnswer>
  release(id: string): void
  /** tests: the ids held now */
  held(): readonly string[]
}

export interface LoginDeskDeps {
  /** one call on the holder's login while the opening takes calls; rejects when it does not */
  run<R>(fn: (login: HolderLogin) => Promise<R>): Promise<R>
  /** a new id: not guessable from an earlier one, never given twice */
  id(): string
}

/** The login of one opening of the holder: the table of opened requests and the calls over it. */
export function loginDesk(deps: LoginDeskDeps): LoginDesk {
  const held = new Map<string, LoginRequest>()
  const decide = async (id: string, call: (login: HolderLogin, request: LoginRequest) => Promise<LoginDecision>): Promise<LoginAnswer> => {
    const request = held.get(id)
    if (request === undefined) return { kind: 'undecided', code: 'unknown-request' }
    held.delete(id)
    try {
      return answerOf(await deps.run((login) => call(login, request)))
    } catch (e) {
      if (isClosed(e)) return { kind: 'undecided', code: 'closed' }
      return isUnknownCommit(e) ? { kind: 'unknown-commit' } : { kind: 'local-error' }
    }
  }
  return {
    async open(raw) {
      try {
        const opened = await deps.run((login) => login.open(raw))
        if (!opened.ok) return openedOf(opened, '')
        const id = deps.id()
        if (held.has(id)) return { kind: 'local-error' }
        held.set(id, opened.request)
        for (const old of held.keys()) {
          if (held.size <= LOGIN_HELD_MAX) break
          held.delete(old)
        }
        return openedOf(opened, id)
      } catch (e) {
        if (isClosed(e)) return { kind: 'refused', reason: 'closed' }
        return isUnknownCommit(e) ? { kind: 'unknown-commit' } : { kind: 'local-error' }
      }
    },
    confirm: (id, give) => decide(id, (login, request) => login.confirm(request, { name: give.name === true, picture: give.picture === true })),
    cancel: (id) => decide(id, (login, request) => login.cancel(request)),
    release(id) {
      held.delete(id)
    },
    held: () => [...held.keys()],
  }
}

/** The services the device holds an identifier for, as the list shows them. */
export const servicesOf = (views: readonly LoginView[]): LoginServiceView[] => views.map((v) => ({ host: v.host, deactivated: v.deactivated }))

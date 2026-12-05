// @vitest-environment node
// The login at services (experimental), the adapter by itself (adapters/rltp/login.ts): every answer
// and every throw of the library's `holder.login` mapped to what the surface is told (the tables of the
// sketch's review are the contract), and the table of opened requests: one id, one decision.
import { describe, expect, it } from 'vitest'
import { InfraError } from '@real-life/trust-protocol'
import type { HolderLogin, LoginDecision, LoginRequest, Opened } from '@real-life/trust-protocol'
import { answerOf, LOGIN_HELD_MAX, loginDesk, openedOf, servicesOf } from '../../src/adapters/rltp/login'
import { GateClosedError } from '../../src/adapters/rltp/gate'

const REQUEST: LoginRequest = Object.freeze({ host: 'dienst.example', name: 'Dienst', expiresAt: 1_800_000_000_000, profile: Object.freeze({ name: 'Anton' }) })
const BOTH = { name: true, picture: true }

/** a holder.login whose answers are scripted; every call is recorded */
function fake(script: { open?: () => Promise<Opened>; decide?: () => Promise<LoginDecision> } = {}) {
  const calls: { call: string; request?: unknown; give?: unknown }[] = []
  const login: HolderLogin = {
    open: async (link) => {
      calls.push({ call: `open ${String(link)}` })
      return script.open ? script.open() : { ok: true, request: REQUEST }
    },
    confirm: async (request, give) => {
      calls.push({ call: 'confirm', request, give })
      return script.decide ? script.decide() : { ok: true, decided: 'now', sent: { state: 'started', reply: { status: 200 } } }
    },
    cancel: async (request) => {
      calls.push({ call: 'cancel', request })
      return script.decide ? script.decide() : { ok: true, decided: 'now', sent: { state: 'started', reply: { status: 200 } } }
    },
  }
  let n = 0
  let closed = false
  const desk = loginDesk({ run: (fn) => (closed ? Promise.reject(new GateClosedError()) : fn(login)), id: () => `id-${++n}` })
  return { desk, calls, close: () => (closed = true) }
}
const opened = async (f: ReturnType<typeof fake>) => {
  const o = await f.desk.open('link')
  if (o.kind !== 'request') throw new Error('not opened')
  return o.request
}

describe('what the library answers to open', () => {
  it('a request: the host, the end and the profile it showed, under the id; the service’s own name and the handle stay behind', () => {
    expect(openedOf({ ok: true, request: REQUEST }, 'id-1')).toEqual({ kind: 'request', request: { id: 'id-1', host: 'dienst.example', expiresAt: 1_800_000_000_000, profile: { name: 'Anton' } } })
    // nothing is put in for what the holder left out
    const shown = { id: 'x', host: 'dienst.example', expiresAt: 1_800_000_000_000 }
    expect(openedOf({ ok: true, request: { ...REQUEST, profile: {} } }, 'x')).toEqual({ kind: 'request', request: { ...shown, profile: {} } })
    expect(openedOf({ ok: true, request: { ...REQUEST, profile: { picture: 'data:image/png;base64,AA==' } } }, 'x')).toEqual({ kind: 'request', request: { ...shown, profile: { picture: 'data:image/png;base64,AA==' } } })
  })

  it.each([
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
  ] as const)('refused with %s: that reason, and nothing of the detail', (reason) => {
    expect(openedOf({ ok: false, reason, detail: 'https://dienst.example said so' }, '')).toEqual({ kind: 'refused', reason })
  })

  it('a reason this version does not know is a fault of this device, never one of the known reasons', () => {
    expect(openedOf({ ok: false, reason: 'something-new' } as unknown as Opened, '')).toEqual({ kind: 'local-error' })
    expect(openedOf({ ok: false, reason: 'toString' } as unknown as Opened, '')).toEqual({ kind: 'local-error' })
  })
})

describe('what the library answers to a decision', () => {
  const started = (reply: Extract<Extract<LoginDecision, { ok: true }>['sent'], { state: 'started' }>['reply']): LoginDecision => ({ ok: true, decided: 'now', sent: { state: 'started', reply } })

  it.each(['unknown-request', 'request-decided', 'request-blocked', 'service-newer', 'service-moved', 'service-deactivated', 'outside-window', 'profile-changed', 'keys-missing'] as const)(
    'refused with %s: undecided, with that code',
    (code) => {
      expect(answerOf({ ok: false, code })).toEqual({ kind: 'undecided', code })
    },
  )

  it('sent and answered: the status; a way back with a 200 alone; a verdict with a 400 alone, and only one of the four', () => {
    expect(answerOf(started({ status: 200 }))).toEqual({ kind: 'replied', status: 200 })
    expect(answerOf(started({ status: 200, returnTo: 'https://dienst.example/login/return?response_code=c' }))).toEqual({ kind: 'replied', status: 200, returnTo: 'https://dienst.example/login/return?response_code=c' })
    expect(answerOf(started({ status: 400 }))).toEqual({ kind: 'replied', status: 400 })
    for (const verdict of ['stale', 'contested', 'invalid', 'unsupported'] as const) {
      expect(answerOf(started({ status: 400, didLogResult: verdict, heldVersionId: '2-x' }))).toEqual({ kind: 'replied', status: 400, verdict })
    }
    expect(answerOf(started({ status: 400, didLogResult: 'something-new' }))).toEqual({ kind: 'replied', status: 400 })
    // what the library does not hand out together is not handed on together either
    expect(answerOf(started({ status: 400, returnTo: 'https://dienst.example/x' }))).toEqual({ kind: 'replied', status: 400 })
    expect(answerOf(started({ status: 500, returnTo: 'https://dienst.example/x', didLogResult: 'stale' }))).toEqual({ kind: 'replied', status: 500 })
    expect(answerOf(started({ status: 200, didLogResult: 'stale' }))).toEqual({ kind: 'replied', status: 200 })
    expect(answerOf(started({ status: 204 }))).toEqual({ kind: 'replied', status: 204 })
  })

  it('sent, no answer: unconfirmed, whatever the transport called it', () => {
    expect(answerOf(started({ error: 'unreachable' }))).toEqual({ kind: 'unconfirmed' })
    expect(answerOf(started({ error: 'too-large' }))).toEqual({ kind: 'unconfirmed' })
  })

  it('decided and not sent: why', () => {
    for (const why of ['window', 'clock', 'closed', 'nothing-to-send'] as const) {
      expect(answerOf({ ok: true, decided: 'now', sent: { state: 'not-sent', why } })).toEqual({ kind: 'unsent', why })
    }
  })

  it('decided before, or the sending unknown: the decision stands and nothing is said about the sending', () => {
    expect(answerOf({ ok: true, decided: 'before', sent: { state: 'unknown' } })).toEqual({ kind: 'sent-unknown' })
    expect(answerOf({ ok: true, decided: 'now', sent: { state: 'unknown' } })).toEqual({ kind: 'sent-unknown' })
    // a repeated decision never reads as an acceptance, whatever came with it
    expect(answerOf({ ok: true, decided: 'before', sent: { state: 'started', reply: { status: 200, returnTo: 'https://dienst.example/x' } } })).toEqual({ kind: 'sent-unknown' })
  })

  it('an answer of no known shape is a fault of this device', () => {
    expect(answerOf({ ok: false, code: 'something-new' } as unknown as LoginDecision)).toEqual({ kind: 'local-error' })
    expect(answerOf({ ok: true, decided: 'now', sent: { state: 'something-new' } } as unknown as LoginDecision)).toEqual({ kind: 'local-error' })
  })
})

describe('the table of opened requests', () => {
  it('a decision gets the handle the library gave, and both values of give, stated', async () => {
    const f = fake()
    const request = await opened(f)
    expect(await f.desk.confirm(request.id, { name: true, picture: false })).toEqual({ kind: 'replied', status: 200 })
    expect(f.calls[1]).toEqual({ call: 'confirm', request: REQUEST, give: { name: true, picture: false } })
    expect(f.calls[1]!.request).toBe(REQUEST)
    // anything but `true` gives nothing
    const second = await opened(f)
    await f.desk.confirm(second.id, { name: 1, picture: 'yes' } as unknown as { name: boolean; picture: boolean })
    expect(f.calls.at(-1)).toMatchObject({ give: { name: false, picture: false } })
  })

  it('one id, one call: the second finds nothing, also while the first runs; a released and an unknown id find nothing', async () => {
    let release: (d: LoginDecision) => void = () => undefined
    const f = fake({ decide: () => new Promise((r) => (release = r)) })
    const request = await opened(f)
    const first = f.desk.confirm(request.id, BOTH)
    expect(await f.desk.confirm(request.id, BOTH)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    expect(await f.desk.cancel(request.id)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    release({ ok: true, decided: 'now', sent: { state: 'started', reply: { status: 200 } } })
    expect(await first).toEqual({ kind: 'replied', status: 200 })
    expect(f.calls.filter((c) => c.call !== 'open link')).toHaveLength(1)

    const left = await opened(f)
    f.desk.release(left.id)
    expect(await f.desk.cancel(left.id)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    for (const id of ['', 'id-0', 'toString', '__proto__']) expect(await f.desk.confirm(id, BOTH)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    expect(f.calls.filter((c) => c.call !== 'open link')).toHaveLength(1)
    expect(f.desk.held()).toEqual([])
  })

  it('a refused opening holds nothing; the table keeps the newest requests and lets the oldest go', async () => {
    const f = fake({ open: async () => ({ ok: false, reason: 'log-unavailable' }) })
    expect(await f.desk.open('link')).toEqual({ kind: 'refused', reason: 'log-unavailable' })
    expect(f.desk.held()).toEqual([])
    const g = fake()
    const ids: string[] = []
    for (let i = 0; i < LOGIN_HELD_MAX + 2; i++) ids.push((await opened(g)).id)
    expect(g.desk.held()).toEqual(ids.slice(2))
    expect(await g.desk.confirm(ids[0]!, BOTH)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    expect((await g.desk.confirm(ids.at(-1)!, BOTH)).kind).toBe('replied')
  })

  it('throws: a commit of unknown outcome is that; a closed holder is closed; anything else says nothing about writing or sending', async () => {
    const thrown = async (e: unknown, call: 'open' | 'confirm' | 'cancel') => {
      const reject = () => Promise.reject(e)
      if (call === 'open') return fake({ open: reject }).desk.open('link')
      const f = fake({ decide: reject })
      const request = await opened(f)
      return call === 'confirm' ? f.desk.confirm(request.id, BOTH) : f.desk.cancel(request.id)
    }
    expect(await thrown(new InfraError('unknown-commit-outcome'), 'open')).toEqual({ kind: 'unknown-commit' })
    expect(await thrown(new InfraError('closed'), 'open')).toEqual({ kind: 'refused', reason: 'closed' })
    for (const call of ['confirm', 'cancel'] as const) {
      expect(await thrown(new InfraError('unknown-commit-outcome'), call)).toEqual({ kind: 'unknown-commit' })
      expect(await thrown(new InfraError('closed'), call)).toEqual({ kind: 'undecided', code: 'closed' })
      expect(await thrown(new InfraError('commit-conflict'), call)).toEqual({ kind: 'local-error' })
      expect(await thrown(new TypeError('give'), call)).toEqual({ kind: 'local-error' })
      expect(await thrown('text', call)).toEqual({ kind: 'local-error' })
    }
    expect(await thrown(new InfraError('commit-conflict'), 'open')).toEqual({ kind: 'local-error' })
    expect(await thrown(new Error('clock'), 'open')).toEqual({ kind: 'local-error' })
  })

  it('a gate that takes no call: nothing opens, nothing is decided, and the id is used up', async () => {
    const f = fake()
    const request = await opened(f)
    f.close()
    expect(await f.desk.open('link')).toEqual({ kind: 'refused', reason: 'closed' })
    expect(await f.desk.confirm(request.id, BOTH)).toEqual({ kind: 'undecided', code: 'closed' })
    expect(f.desk.held()).toEqual([])
    expect(f.calls.map((c) => c.call)).toEqual(['open link'])
  })

  it('the list shows the host and whether the service is deactivated, nothing else', () => {
    expect(servicesOf([{ host: 'dienst.example', service: 'did:webvh:x:dienst.example', identifier: 'did:vh:y', deactivated: true }])).toEqual([{ host: 'dienst.example', deactivated: true }])
  })
})

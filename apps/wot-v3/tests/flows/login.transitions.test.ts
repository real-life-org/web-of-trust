// @vitest-environment node
// Login at a service (experimental, flows/login.ts): every row of the login table, through the real
// runner of the page (hooks/login.ts) with a port whose answers are scripted and the fake platform's browser.
// The contract is the mapping of the sketch's review: every answer of the port has its state, the
// decision of the person stays with the state, and only a confirmation answered with 200 is accepted.
import { describe, expect, it } from 'vitest'
import type { AppPort, LoginAnswer, LoginOpened, LoginRequestView } from '../../src/port'
import { createFakePlatform, virtualClock } from '../../src/platform/fake'
import { loginCanRetry, loginMachine, loginNeeds, loginShared, LOGIN_STATES, LOGIN_TABLE, type LoginEvent, type LoginState } from '../../src/flows/login'
import type { FlowRunner } from '../../src/hooks/flow-runner'
import { createLoginRunner } from '../../src/hooks/login'
import { tableCoverage } from './world'

const cover = tableCoverage('login', LOGIN_TABLE)
const T0 = Date.parse('2026-12-05T10:00:00Z')
const RAW = 'https://web-of-trust.de/a#client_id=decentralized_identifier%3Adid%3Awebvh%3AQmScid%3Adienst.example&request_uri=https%3A%2F%2Fdienst.example%2Flogin%2Frequest%2Fabc'
const PIC = 'data:image/webp;base64,AAAA'
const request = (n = 1, profile: LoginRequestView['profile'] = { name: 'Anton', picture: PIC }): LoginRequestView => ({ id: `id-${n}`, host: 'dienst.example', expiresAt: T0 + 300_000, profile })
const OPENED = (n = 1): LoginOpened => ({ kind: 'request', request: request(n) })
const BOTH = { name: true, picture: true }
const BACK = 'https://dienst.example/login/return?response_code=c'

/** the port's call rejects (it never should): the script's mark for it */
const REJECT = Symbol('reject') as unknown as LoginAnswer & LoginOpened
type Answer = LoginAnswer | Promise<LoginAnswer>
function setup(script: { opens?: (LoginOpened | Promise<LoginOpened>)[]; answers?: Answer[] } = {}, raw = RAW) {
  const opens = [...(script.opens ?? [OPENED()])]
  const answers = [...(script.answers ?? [])]
  const calls: string[] = []
  const given: unknown[] = []
  const port = {
    trust: {
      openLogin: async (r: string) => {
        calls.push(`open ${r === raw ? 'raw' : r}`)
        const next = opens.shift()
        if (next === undefined) throw new Error('an opening the test did not script')
        if (next === REJECT) throw new Error('port')
        return next
      },
      confirmLogin: async (id: string, give: unknown) => {
        calls.push(`confirm ${id}`)
        given.push(give)
        const next = answers.shift()
        if (next === undefined) throw new Error('an answer the test did not script')
        if (next === REJECT) throw new Error('port')
        return next
      },
      cancelLogin: async (id: string) => {
        calls.push(`cancel ${id}`)
        const next = answers.shift()
        if (next === undefined) throw new Error('an answer the test did not script')
        if (next === REJECT) throw new Error('port')
        return next
      },
      releaseLogin: (id: string) => {
        calls.push(`release ${id}`)
      },
    },
  } as unknown as AppPort
  const platform = createFakePlatform({ clock: virtualClock(T0, 'Europe/Berlin') })
  const runner: FlowRunner<LoginState, LoginEvent> = cover.track(createLoginRunner(port, platform, raw))
  const until = async <N extends LoginState['name']>(name: N): Promise<Extract<LoginState, { name: N }>> => {
    for (let i = 0; i < 200; i++) {
      const s = runner.get()
      if (s.name === name) return s as Extract<LoginState, { name: N }>
      await new Promise((r) => setTimeout(r, 2))
    }
    throw new Error(`login: expected ${name}, still ${runner.get().name}`)
  }
  /** the page to the answer of a decision */
  const decided = async (choice: 'confirm' | 'decline') => {
    await until('review')
    runner.send(choice === 'confirm' ? { type: 'confirm', give: BOTH } : { type: 'decline' })
    await runner.idle()
    return runner.get()
  }
  return { runner, until, decided, calls, given, browser: platform.browser }
}
const hold = <T>() => {
  let open: (v: T) => void = () => undefined
  const promise = new Promise<T>((r) => (open = r))
  return { promise, open }
}

describe('opening', () => {
  it('the page opens the link once, as it was given, and shows what the opening answered', async () => {
    const f = setup()
    expect(f.runner.get()).toMatchObject({ name: 'opening', raw: RAW, changed: false })
    const review = await f.until('review')
    expect(review).toMatchObject({ raw: RAW, request: request(), changed: false })
    await f.runner.idle()
    expect(f.calls).toEqual(['open raw'])
  })

  it.each([
    ['closed', true],
    ['link-invalid', false],
    ['log-unavailable', true],
    ['service-invalid', false],
    ['service-unsupported', false],
    ['service-newer', false],
    ['service-moved', false],
    ['service-deactivated', false],
    ['request-unavailable', true],
    ['request-invalid', false],
    ['method-unsupported', false],
    ['request-decided', false],
    ['request-blocked', false],
    ['outside-window', false],
  ] as const)('refused with %s: its own reason; another try is offered: %s', async (reason, again) => {
    const f = setup({ opens: [{ kind: 'refused', reason }, OPENED(2)] })
    const s = await f.until('unopened')
    expect(s.reason).toBe(reason)
    expect(loginCanRetry(s)).toBe(again)
    f.runner.send({ type: 'retry' })
    if (again) {
      expect((await f.until('review')).request.id).toBe('id-2')
      expect(f.calls).toEqual(['open raw', 'open raw'])
    } else {
      expect(f.runner.get()).toBe(s)
      expect(f.calls).toEqual(['open raw'])
    }
  })

  it('an unknown commit and a fault of this device are their own reasons, never a refusal of the service; back leaves', async () => {
    const u = setup({ opens: [{ kind: 'unknown-commit' }] })
    expect((await u.until('unopened')).reason).toBe('unknown-commit')
    const bad: unknown[] = [{ kind: 'local-error' }, { kind: 'refused', reason: 'something-new' }, { kind: 'request', request: { id: '', host: 'dienst.example', expiresAt: 1, profile: {} } }, { kind: 'request', request: { id: 'x', host: 'dienst.example' } }, null, 'text', REJECT]
    for (const o of bad) {
      const f = setup({ opens: [o as LoginOpened] })
      const s = await f.until('unopened')
      expect(s.reason).toBe('local-error')
      expect(loginCanRetry(s)).toBe(true)
      f.runner.send({ type: 'back' })
      await f.until('exit')
    }
  })

  it('back at any moment around the port’s answer: the page is gone, and the request is released exactly once', async () => {
    // the window between the port's answer and its take-over by the runner is a few turns of the
    // microtask queue wide: back is sent after each number of turns, before and after it
    for (let turns = 0; turns < 12; turns++) {
      const o = hold<LoginOpened>()
      const f = setup({ opens: [o.promise] })
      await new Promise((r) => setTimeout(r, 5))
      o.open(OPENED())
      for (let i = 0; i < turns; i++) await Promise.resolve()
      f.runner.send({ type: 'back' })
      await f.runner.idle()
      await new Promise((r) => setTimeout(r, 5))
      expect(f.runner.get().name, `after ${turns} turns`).toBe('exit')
      expect(f.calls, `after ${turns} turns`).toEqual(['open raw', 'release id-1'])
    }
  })

  it('a runner that ends releases what it holds: a request shown, and one that opens only afterwards', async () => {
    const shown = setup()
    await shown.until('review')
    shown.runner.dispose()
    expect(shown.calls).toEqual(['open raw', 'release id-1'])
    const o = hold<LoginOpened>()
    const late = setup({ opens: [o.promise] })
    await new Promise((r) => setTimeout(r, 5))
    late.runner.dispose()
    o.open(OPENED())
    await new Promise((r) => setTimeout(r, 5))
    expect(late.calls).toEqual(['open raw', 'release id-1'])
    // let go of once, however often the runner ends
    const sent = setup({ answers: [{ kind: 'replied', status: 200 }] })
    await sent.decided('confirm')
    sent.runner.dispose()
    sent.runner.dispose()
    expect(sent.calls).toEqual(['open raw', 'confirm id-1', 'release id-1'])
    // the runner ends at the very tap, before the decision reached the port: the request is released,
    // not left with the adapter, and nothing is decided
    for (const tap of [{ type: 'confirm', give: BOTH }, { type: 'decline' }] as LoginEvent[]) {
      const f = setup()
      await f.until('review')
      f.runner.subscribe(() => {
        if (f.runner.get().name === 'sending') f.runner.dispose()
      })
      f.runner.send(tap)
      await new Promise((r) => setTimeout(r, 5))
      expect(f.calls).toEqual(['open raw', 'release id-1'])
    }
    // and while the decision is under way: the id stays until the runner ends, then it is let go
    const a = hold<LoginAnswer>()
    const under = setup({ answers: [a.promise] })
    await under.until('review')
    under.runner.send({ type: 'confirm', give: BOTH })
    await new Promise((r) => setTimeout(r, 5))
    expect(under.calls).toEqual(['open raw', 'confirm id-1'])
    under.runner.dispose()
    expect(under.calls).toEqual(['open raw', 'confirm id-1', 'release id-1'])
  })

  it('back while the link is opened leaves; the request that still opens is released and reaches no page', async () => {
    const o = hold<LoginOpened>()
    const f = setup({ opens: [o.promise] })
    await new Promise((r) => setTimeout(r, 5))
    f.runner.send({ type: 'back' })
    expect(f.runner.get().name).toBe('exit')
    o.open(OPENED())
    await f.runner.idle()
    expect(f.runner.get().name).toBe('exit')
    expect(f.calls).toEqual(['open raw', 'release id-1'])
  })
})

describe('the decision', () => {
  it('back from the request decides nothing: the request is released, nothing is sent', async () => {
    const f = setup()
    await f.until('review')
    f.runner.send({ type: 'back' })
    await f.until('exit')
    await f.runner.idle()
    expect(f.calls).toEqual(['open raw', 'release id-1'])
  })

  it('confirm sends what the person chose, both values stated; a second tap and a decline after it do nothing', async () => {
    const a = hold<LoginAnswer>()
    const f = setup({ answers: [a.promise] })
    await f.until('review')
    f.runner.send({ type: 'confirm', give: { name: true, picture: false } })
    f.runner.send({ type: 'confirm', give: BOTH })
    f.runner.send({ type: 'decline' })
    f.runner.send({ type: 'retry' })
    f.runner.send({ type: 'done' })
    expect(f.runner.get()).toMatchObject({ name: 'sending', choice: 'confirm', give: { name: true, picture: false } })
    a.open({ kind: 'replied', status: 200 })
    expect(await f.until('accepted')).toMatchObject({ choice: 'confirm', give: { name: true, picture: false }, returned: 'none' })
    // the answer is there: the page lets go of the id (the adapter took the request with the decision)
    expect(f.calls).toEqual(['open raw', 'confirm id-1', 'release id-1'])
    expect(f.given).toEqual([{ name: true, picture: false }])
    // nothing after the answer sends again
    for (const e of [{ type: 'confirm', give: BOTH }, { type: 'decline' }, { type: 'retry' }, { type: 'return' }] as LoginEvent[]) f.runner.send(e)
    await f.runner.idle()
    expect(f.calls).toEqual(['open raw', 'confirm id-1', 'release id-1'])
    expect(f.runner.get().name).toBe('accepted')
    expect(f.browser.opened).toEqual([])
    f.runner.send({ type: 'done' })
    await f.until('exit')
  })

  it('a give that is no pair of booleans gives nothing', async () => {
    const f = setup({ answers: [{ kind: 'replied', status: 200 }] })
    await f.until('review')
    f.runner.send({ type: 'confirm', give: { name: 'yes', picture: 1 } as unknown as { name: boolean; picture: boolean } })
    await f.until('accepted')
    expect(f.given).toEqual([{ name: false, picture: false }])
  })

  it('confirmed, 200, a way back: the browser is opened with exactly that address; a blocked browser leaves the way on the page', async () => {
    const f = setup({ answers: [{ kind: 'replied', status: 200, returnTo: BACK }] })
    expect(await f.decided('confirm')).toMatchObject({ name: 'accepted', returned: 'opened', url: BACK })
    expect(f.browser.opened).toEqual([BACK])
    f.browser.available = false
    f.runner.send({ type: 'return' })
    await f.runner.idle()
    expect(f.runner.get()).toMatchObject({ name: 'accepted', returned: 'failed', url: BACK })
    f.runner.send({ type: 'back' })
    await f.until('exit')
  })

  it('declined, 200: declined, and a way back that came with it is never opened', async () => {
    const f = setup({ answers: [{ kind: 'replied', status: 200, returnTo: BACK }] })
    expect(await f.decided('decline')).toMatchObject({ name: 'declined', choice: 'decline', give: { name: false, picture: false } })
    expect(f.browser.opened).toEqual([])
    expect(f.calls).toEqual(['open raw', 'cancel id-1', 'release id-1'])
    f.runner.send({ type: 'done' })
    await f.until('exit')
  })

  it.each(['confirm', 'decline'] as const)('%s: an answer that is no 200 is no acceptance, whatever came with it', async (choice) => {
    for (const [answer, state] of [
      [{ kind: 'replied', status: 400 }, { name: 'answered', status: 400 }],
      [{ kind: 'replied', status: 500, returnTo: BACK }, { name: 'answered', status: 500 }],
      [{ kind: 'replied', status: 204 }, { name: 'answered', status: 204 }],
      [{ kind: 'unconfirmed' }, { name: 'unconfirmed' }],
      [{ kind: 'unsent', why: 'window' }, { name: 'decided-unsent', why: 'window' }],
      [{ kind: 'unsent', why: 'clock' }, { name: 'decided-unsent', why: 'clock' }],
      [{ kind: 'unsent', why: 'closed' }, { name: 'decided-unsent', why: 'closed' }],
      [{ kind: 'unsent', why: 'nothing-to-send' }, { name: 'decided-unsent', why: 'nothing-to-send' }],
      [{ kind: 'unsent', why: 'something-new' }, { name: 'decided-unsent', why: 'nothing-to-send' }],
      [{ kind: 'sent-unknown' }, { name: 'decided-before' }],
      [{ kind: 'unknown-commit' }, { name: 'unknown-commit', raw: RAW }],
      [{ kind: 'local-error' }, { name: 'local-error', raw: RAW }],
      [{ kind: 'replied' }, { name: 'local-error' }],
      [{ kind: 'undecided', code: 'something-new' }, { name: 'local-error' }],
      [{ kind: 'something-new' }, { name: 'local-error' }],
      [null, { name: 'local-error' }],
      [REJECT, { name: 'local-error' }],
    ] as [Answer, Partial<LoginState>][]) {
      const f = setup({ answers: [answer] })
      const s = await f.decided(choice)
      expect(s).toMatchObject({ ...state, choice, request: request() })
      expect(f.browser.opened).toEqual([])
      // every one of them ends here: the page leaves, and nothing was sent a second time
      f.runner.send({ type: 'done' })
      await f.until('exit')
      expect(f.calls.filter((c) => !c.startsWith('open'))).toEqual([`${choice === 'confirm' ? 'confirm' : 'cancel'} id-1`, 'release id-1'])
    }
  })

  it('a verdict is the service’s word on a confirmation with 400: one of the four, and none for a refusal of the person', async () => {
    for (const verdict of ['stale', 'contested', 'invalid', 'unsupported'] as const) {
      expect(await setup({ answers: [{ kind: 'replied', status: 400, verdict }] }).decided('confirm')).toMatchObject({ name: 'answered', status: 400, verdict })
      expect(await setup({ answers: [{ kind: 'replied', status: 400, verdict }] }).decided('decline')).not.toHaveProperty('verdict')
      expect(await setup({ answers: [{ kind: 'replied', status: 500, verdict }] }).decided('confirm')).not.toHaveProperty('verdict')
    }
    expect(await setup({ answers: [{ kind: 'replied', status: 400, verdict: 'something-new' } as unknown as LoginAnswer] }).decided('confirm')).not.toHaveProperty('verdict')
  })

  it.each([
    ['unknown-request', true],
    ['closed', true],
    ['request-decided', false],
    ['request-blocked', false],
    ['service-newer', false],
    ['service-moved', false],
    ['service-deactivated', false],
    ['outside-window', false],
    ['keys-missing', false],
  ] as const)('undecided with %s: nothing written, nothing sent; the link again is offered: %s', async (code, again) => {
    for (const choice of ['confirm', 'decline'] as const) {
      const f = setup({ opens: [OPENED(), OPENED(2)], answers: [{ kind: 'undecided', code }] })
      const s = await f.decided(choice)
      expect(s).toMatchObject({ name: 'undecided', code, choice, raw: RAW })
      expect(loginCanRetry(s)).toBe(again)
      f.runner.send({ type: 'retry' })
      if (again) expect((await f.until('review')).request.id).toBe('id-2')
      else expect(f.runner.get()).toBe(s)
      f.runner.send({ type: 'back' })
      await f.until('exit')
    }
  })

  it('profile-changed: the request opens again, says that it changed, and waits for a new tap', async () => {
    const f = setup({ opens: [OPENED(), { kind: 'request', request: request(2, { name: 'Anton T.' }) }], answers: [{ kind: 'undecided', code: 'profile-changed' }, { kind: 'replied', status: 200 }] })
    await f.decided('confirm')
    const review = await f.until('review')
    expect(review).toMatchObject({ changed: true, request: { id: 'id-2', profile: { name: 'Anton T.' } } })
    await f.runner.idle()
    // no tap, no decision; the id of the first opening is let go once the new request is shown
    expect(f.calls).toEqual(['open raw', 'confirm id-1', 'open raw', 'release id-1'])
    f.runner.send({ type: 'confirm', give: BOTH })
    await f.until('accepted')
    expect(f.calls).toEqual(['open raw', 'confirm id-1', 'open raw', 'release id-1', 'confirm id-2', 'release id-2'])
    // where the request does not open again, that is said, with its reason
    const g = setup({ opens: [OPENED(), { kind: 'refused', reason: 'outside-window' }], answers: [{ kind: 'undecided', code: 'profile-changed' }] })
    await g.decided('confirm')
    expect((await g.until('unopened')).reason).toBe('outside-window')
  })

  it('an unknown commit and a fault of this device offer the link again: it opens anew and asks anew', async () => {
    for (const kind of ['unknown-commit', 'local-error'] as const) {
      const f = setup({ opens: [OPENED(), { kind: 'refused', reason: 'request-decided' }], answers: [{ kind }] })
      const s = await f.decided('confirm')
      expect(loginCanRetry(s)).toBe(true)
      f.runner.send({ type: 'retry' })
      expect((await f.until('unopened')).reason).toBe('request-decided')
      expect(f.calls).toEqual(['open raw', 'confirm id-1', 'release id-1', 'open raw'])
    }
  })

  it('system back while the answer is under way leaves the page: nothing is revoked, nothing repeated, and the late answer opens no browser', async () => {
    const a = hold<LoginAnswer>()
    const f = setup({ answers: [a.promise] })
    await f.until('review')
    f.runner.send({ type: 'confirm', give: BOTH })
    f.runner.send({ type: 'back' })
    expect(f.runner.get().name).toBe('exit')
    a.open({ kind: 'replied', status: 200, returnTo: BACK })
    await f.runner.idle()
    expect(f.runner.get().name).toBe('exit')
    expect(f.browser.opened).toEqual([])
    expect(f.calls).toEqual(['open raw', 'confirm id-1', 'release id-1'])
  })

  it('back at the very change of a state: the effect of the state that was left does not start', async () => {
    // a subscriber that leaves as soon as it sees the state: no browser is opened for a page that is gone
    const f = setup({ answers: [{ kind: 'replied', status: 200, returnTo: BACK }] })
    f.runner.subscribe(() => {
      if (f.runner.get().name === 'returning') f.runner.send({ type: 'back' })
    })
    await f.decided('confirm')
    await f.until('exit')
    await new Promise((r) => setTimeout(r, 5))
    expect(f.browser.opened).toEqual([])
    // and no decision goes out for one: the request is released instead
    for (const tap of [{ type: 'confirm', give: BOTH }, { type: 'decline' }] as LoginEvent[]) {
      const g = setup()
      await g.until('review')
      g.runner.subscribe(() => {
        if (g.runner.get().name === 'sending') g.runner.send({ type: 'back' })
      })
      g.runner.send(tap)
      await new Promise((r) => setTimeout(r, 5))
      expect(g.runner.get().name).toBe('exit')
      expect(g.calls).toEqual(['open raw', 'release id-1'])
    }
    // without the back the browser opens
    const h = setup({ answers: [{ kind: 'replied', status: 200, returnTo: BACK }] })
    await h.decided('confirm')
    expect(h.browser.opened).toEqual([BACK])
  })

  it('back while the browser is opened leaves', async () => {
    const f = setup({ answers: [{ kind: 'replied', status: 200, returnTo: BACK }] })
    await f.until('review')
    const machine = loginMachine()
    // the state between the answer and the browser, taken by the machine itself
    const sending = machine.transition(f.runner.get(), { type: 'confirm', give: BOTH }).state
    const returning = machine.transition(sending, { type: 'result', id: 'login.confirm', run: sending.run, result: { ok: true, value: { kind: 'replied', status: 200, returnTo: BACK } } })
    expect(returning).toMatchObject({ state: { name: 'returning', url: BACK }, effects: [{ id: 'login.browser', url: BACK }] })
    const left = machine.transition(returning.state, { type: 'back' })
    expect(left).toMatchObject({ state: { name: 'exit' }, row: 'returning.back' })
    cover.mark('returning.back')
    // a result of the run that was left reaches nothing
    expect(machine.transition(left.state, { type: 'result', id: 'login.browser', run: returning.state.run, result: { ok: true } }).row).toBeNull()
  })
})

describe('what the machine holds to', () => {
  it('a result of another run, or of the other decision, reaches no state', async () => {
    const machine = loginMachine()
    const review: LoginState = { name: 'review', run: 3, raw: RAW, request: request(), changed: false }
    const sending = machine.transition(review, { type: 'decline' }).state
    const ok = { ok: true, value: { kind: 'replied', status: 200, returnTo: BACK } }
    expect(machine.transition(sending, { type: 'result', id: 'login.cancel', run: sending.run - 1, result: ok }).row).toBeNull()
    expect(machine.transition(sending, { type: 'result', id: 'login.confirm', run: sending.run, result: ok }).row).toBeNull()
    expect(machine.transition(sending, { type: 'result', id: 'login.open', run: sending.run, result: { ok: true, value: OPENED(9) } }).row).toBeNull()
    expect(machine.transition(sending, { type: 'result', id: 'login.cancel', run: sending.run, result: ok })).toMatchObject({ state: { name: 'declined' }, effects: [] })
  })

  it('the states of the table are the states of the machine, and every row starts in one of them', () => {
    expect(new Set(LOGIN_TABLE.map((r) => r.from))).toEqual(new Set(LOGIN_STATES.filter((s) => s !== 'exit')))
    // no row leads back into the sending but the two taps on the request
    expect(LOGIN_TABLE.filter((r) => r.to.startsWith('sending')).map((r) => r.id)).toEqual(['review.confirm', 'review.decline'])
    expect(LOGIN_TABLE.filter((r) => r.effects?.some((e) => e === 'login.confirm' || e === 'login.cancel')).map((r) => r.id)).toEqual(['review.confirm', 'review.decline'])
    expect(LOGIN_TABLE.filter((r) => r.effects?.includes('login.browser')).map((r) => r.id)).toEqual(['sending.result.return', 'accepted.return'])
  })

  it('which opened request a state still needs', () => {
    const review: LoginState = { name: 'review', run: 1, raw: RAW, request: request(1), changed: false }
    const sending: LoginState = { name: 'sending', run: 2, raw: RAW, request: request(1), choice: 'confirm', give: BOTH }
    const done: LoginState = { name: 'accepted', run: 2, request: request(1), choice: 'confirm', give: BOTH, returned: 'none' }
    expect([loginNeeds(review, 'id-1'), loginNeeds(review, 'id-2'), loginNeeds(sending, 'id-1'), loginNeeds(sending, 'id-2')]).toEqual([true, false, true, false])
    expect(loginNeeds({ name: 'opening', run: 0, raw: RAW, changed: false }, 'id-1')).toBe(true)
    for (const s of [done, { name: 'unopened', run: 0, raw: RAW, reason: 'closed' }, { name: 'exit', run: 0 }] as LoginState[]) expect(loginNeeds(s, 'id-1'), s.name).toBe(false)
  })

  it('what is shown as shared is the request’s profile under the choice, never more', () => {
    const r = request()
    expect(loginShared(r, BOTH)).toEqual({ name: 'Anton', picture: PIC })
    expect(loginShared(r, { name: true, picture: false })).toEqual({ name: 'Anton' })
    expect(loginShared(r, { name: false, picture: true })).toEqual({ picture: PIC })
    expect(loginShared(r, { name: false, picture: false })).toEqual({})
    expect(loginShared(request(1, {}), BOTH)).toEqual({})
  })
})

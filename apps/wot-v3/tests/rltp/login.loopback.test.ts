// @vitest-environment node
// The login at services (experimental) on the real adapter and the real library, against the library's
// own service side (`createLoginService`, tests/rltp/login-service.ts). What each side holds at the end
// is asked of both: the port's answer, the service's attempt as the waiting browser collects it, and
// every exchange that went over the wire (the app sends nothing but what the library sends: one log,
// one request, one POST).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { virtualClock } from '../../src/platform/fake'
import { secret } from '../../src/port'
import type { LoginOpened, LoginRequestView } from '../../src/port'
import { LOOPBACK_PHRASES, loopbackDevice, memoryCarrier, type LoopbackDevice } from '../../harness/loopback'
import { serviceWorld, type ServiceWorld } from './login-service'

const T0 = Date.parse('2026-12-05T10:00:00Z')

afterEach(() => {
  vi.unstubAllGlobals()
})

async function world(o: { people?: number } = {}) {
  const clock = virtualClock(T0, 'Europe/Berlin')
  const carrier = memoryCarrier()
  const w = await serviceWorld(clock)
  vi.stubGlobal('fetch', w.fetch)
  const devices: LoopbackDevice[] = []
  for (let i = 0; i < (o.people ?? 1); i++) devices.push(await loopbackDevice({ carrier, id: `D${i}`, name: i === 0 ? 'Anton' : 'Bea', words: LOOPBACK_PHRASES[i]!, clock, seed: 71 + 2 * i }))
  return { clock, w, devices, A: devices[0]! }
}

const requestOf = (o: LoginOpened): LoginRequestView => {
  if (o.kind !== 'request') throw new Error(`the link did not open: ${JSON.stringify(o)}`)
  return o.request
}
const startOf = async (w: ServiceWorld, mode: 'cross-device' | 'same-device' = 'cross-device') => {
  const s = await w.service.start(mode, { binding: 'cookie' })
  if (s.kind !== 'started') throw new Error(`the service did not start: ${s.kind}`)
  return s
}
const BOTH = { name: true, picture: true }

describe('login at a service on the real adapter', () => {
  it('QR: the link opens with the verified host and the own name; a confirmation is accepted, and the browser that waits collects the login', async () => {
    const { w, A } = await world()
    const s = await startOf(w)
    const request = requestOf(await A.port.trust.openLogin(s.link))
    expect(request).toMatchObject({ host: 'dienst.example', expiresAt: s.expiresAt, profile: { name: 'Anton' } })
    // opening fetched the log and the request, and sent nothing
    expect(w.exchanges.map((e) => e.method)).toEqual(['GET', 'GET'])
    expect(await A.port.trust.logins()).toEqual({ ok: true, value: [] })

    expect(await A.port.trust.confirmLogin(request.id, BOTH)).toEqual({ kind: 'replied', status: 200 })
    expect(w.posts()).toHaveLength(1)
    const login = await w.service.collect(s.attempt, { binding: 'cookie' })
    expect(login).toMatchObject({ kind: 'login', name: 'Anton' })
    expect(await A.port.trust.logins()).toEqual({ ok: true, value: [{ host: 'dienst.example', deactivated: false }] })

    // the same person again, the name turned off: the same identifier, no name
    const s2 = await startOf(w)
    const again = requestOf(await A.port.trust.openLogin(s2.link))
    expect(await A.port.trust.confirmLogin(again.id, { name: false, picture: false })).toEqual({ kind: 'replied', status: 200 })
    const second = await w.service.collect(s2.attempt, { binding: 'cookie' })
    expect(second).toMatchObject({ kind: 'login', did: (login as { did: string }).did })
    expect(second).not.toHaveProperty('name')
    expect(await A.port.trust.logins()).toEqual({ ok: true, value: [{ host: 'dienst.example', deactivated: false }] })
  })

  it('two people at one service have two identifiers', async () => {
    const { w, devices } = await world({ people: 2 })
    const dids: string[] = []
    for (const d of devices) {
      const s = await startOf(w)
      const request = requestOf(await d.port.trust.openLogin(s.link))
      expect(await d.port.trust.confirmLogin(request.id, BOTH)).toEqual({ kind: 'replied', status: 200 })
      const login = await w.service.collect(s.attempt, { binding: 'cookie' })
      expect(login).toMatchObject({ kind: 'login', did: expect.stringMatching(/^did:vh:/) })
      dids.push((login as { did: string }).did)
    }
    expect(dids).toHaveLength(2)
    expect(dids[1]).not.toBe(dids[0])
  })

  it('the same device: the answer carries the way back on the service’s origin, and the browser redeems it', async () => {
    const { w, A } = await world()
    const s = await startOf(w, 'same-device')
    const request = requestOf(await A.port.trust.openLogin(s.link))
    const answer = await A.port.trust.confirmLogin(request.id, BOTH)
    expect(answer).toMatchObject({ kind: 'replied', status: 200 })
    const back = new URL((answer as { returnTo: string }).returnTo)
    expect([back.origin, back.pathname]).toEqual(['https://dienst.example', '/login/return'])
    expect((await w.service.redeem(s.attempt, back.searchParams.get('response_code'), { binding: 'cookie' })).kind).toBe('login')
  })

  it('a way back on another origin is not handed on; an answer that is no 200 is no acceptance', async () => {
    const { w, A } = await world()
    const s = await startOf(w, 'same-device')
    const request = requestOf(await A.port.trust.openLogin(s.link))
    w.answer = () => new Response(JSON.stringify({ redirect_uri: 'https://angreifer.example/fang?response_code=c' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    expect(await A.port.trust.confirmLogin(request.id, BOTH)).toEqual({ kind: 'replied', status: 200 })

    const s2 = await startOf(w)
    const second = requestOf(await A.port.trust.openLogin(s2.link))
    w.answer = () => new Response(JSON.stringify({ error: 'invalid_request', did_log_result: 'stale', held_version_id: '2-x' }), { status: 400, headers: { 'Content-Type': 'application/json' } })
    expect(await A.port.trust.confirmLogin(second.id, BOTH)).toEqual({ kind: 'replied', status: 400, verdict: 'stale' })

    const s3 = await startOf(w)
    const third = requestOf(await A.port.trust.openLogin(s3.link))
    w.answer = () => new Response('', { status: 500, headers: { 'Content-Type': 'text/plain' } })
    expect(await A.port.trust.confirmLogin(third.id, BOTH)).toEqual({ kind: 'replied', status: 500 })
  })

  it('declining decides the request and tells the service; the same link does not open again', async () => {
    const { w, A } = await world()
    const s = await startOf(w)
    const request = requestOf(await A.port.trust.openLogin(s.link))
    expect(await A.port.trust.cancelLogin(request.id)).toEqual({ kind: 'replied', status: 200 })
    expect(Object.fromEntries(new URLSearchParams(w.posts()[0]!.body))).toMatchObject({ error: 'user_cancelled' })
    expect(await w.service.collect(s.attempt, { binding: 'cookie' })).toEqual({ kind: 'pending', notice: 'user_cancelled' })
    expect(await A.port.trust.logins()).toEqual({ ok: true, value: [] })
    expect(await A.port.trust.openLogin(s.link)).toEqual({ kind: 'refused', reason: 'request-decided' })
  })

  it('one id is one decision: a double tap, an id released, an id never given', async () => {
    const { w, A } = await world()
    const s = await startOf(w)
    const request = requestOf(await A.port.trust.openLogin(s.link))
    const [first, second] = await Promise.all([A.port.trust.confirmLogin(request.id, BOTH), A.port.trust.confirmLogin(request.id, BOTH)])
    expect(first).toEqual({ kind: 'replied', status: 200 })
    expect(second).toEqual({ kind: 'undecided', code: 'unknown-request' })
    expect(await A.port.trust.cancelLogin(request.id)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    expect(w.posts()).toHaveLength(1)

    const s2 = await startOf(w)
    const left = requestOf(await A.port.trust.openLogin(s2.link))
    A.port.trust.releaseLogin(left.id)
    expect(await A.port.trust.confirmLogin(left.id, BOTH)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    expect(await A.port.trust.confirmLogin('not-an-id', BOTH)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    expect(w.posts()).toHaveLength(1)
    // the request left open is still open: the link opens it again
    expect((await A.port.trust.openLogin(s2.link)).kind).toBe('request')
  })

  it('two pages for one request: the same decision again sends nothing and says nothing about the sending; the other decision is refused, and the first stands', async () => {
    const { w, A } = await world()
    const s = await startOf(w)
    const first = requestOf(await A.port.trust.openLogin(s.link))
    const second = requestOf(await A.port.trust.openLogin(s.link))
    const third = requestOf(await A.port.trust.openLogin(s.link))
    expect(new Set([first.id, second.id, third.id]).size).toBe(3)
    expect(await A.port.trust.confirmLogin(first.id, BOTH)).toEqual({ kind: 'replied', status: 200 })
    expect(await A.port.trust.confirmLogin(second.id, BOTH)).toEqual({ kind: 'sent-unknown' })
    expect(await A.port.trust.cancelLogin(third.id)).toEqual({ kind: 'undecided', code: 'request-decided' })
    expect(w.posts()).toHaveLength(1)
    expect((await w.service.collect(s.attempt, { binding: 'cookie' })).kind).toBe('login')

    // the other way round: declined first, a confirmation through another page is refused and gives no identifier
    const s2 = await startOf(w)
    const no = requestOf(await A.port.trust.openLogin(s2.link))
    const yes = requestOf(await A.port.trust.openLogin(s2.link))
    expect(await A.port.trust.cancelLogin(no.id)).toEqual({ kind: 'replied', status: 200 })
    expect(await A.port.trust.confirmLogin(yes.id, BOTH)).toEqual({ kind: 'undecided', code: 'request-decided' })
    expect(w.posts()).toHaveLength(2)
    expect(await w.service.collect(s2.attempt, { binding: 'cookie' })).toEqual({ kind: 'pending', notice: 'user_cancelled' })
  })

  it('the answer stands whatever the session does after it: a clock that fails once the service has answered changes nothing', async () => {
    const { w, A, clock } = await world()
    const s = await startOf(w, 'same-device')
    const request = requestOf(await A.port.trust.openLogin(s.link))
    const now = clock.now.bind(clock)
    let broken = false
    clock.now = () => {
      if (broken) throw new Error('clock')
      return now()
    }
    const fetched = w.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fetched(input, init)
      // from the service's answer to the POST on, the device's clock cannot be read
      if (init?.method === 'POST') broken = true
      return res
    })
    const answer = await A.port.trust.confirmLogin(request.id, BOTH)
    broken = false
    clock.now = now
    expect(answer).toMatchObject({ kind: 'replied', status: 200 })
    expect(new URL((answer as { returnTo: string }).returnTo).origin).toBe('https://dienst.example')
  })

  it('an answer that does not arrive is a missing confirmation, not a failure: the service holds the login', async () => {
    const { w, A } = await world()
    const s = await startOf(w)
    const request = requestOf(await A.port.trust.openLogin(s.link))
    w.lose = true
    expect(await A.port.trust.confirmLogin(request.id, BOTH)).toEqual({ kind: 'unconfirmed' })
    expect((await w.service.collect(s.attempt, { binding: 'cookie' })).kind).toBe('login')
    // the device holds the identifier, whatever it heard
    expect(await A.port.trust.logins()).toEqual({ ok: true, value: [{ host: 'dienst.example', deactivated: false }] })
    expect(await A.port.trust.openLogin(s.link)).toMatchObject({ kind: 'refused' })
  })

  it('what does not open: a text that is no login link (nothing is fetched), a service that cannot be reached, a request that ran out', async () => {
    const { w, A, clock } = await world()
    for (const raw of ['https://web-of-trust.de/a#openid%3A%2F%2F%3Fx', 'https://web-of-trust.de/c#card', 'https://web-of-trust.de/a/#client_id=x&request_uri=y', '']) {
      expect(await A.port.trust.openLogin(raw)).toEqual({ kind: 'refused', reason: 'link-invalid' })
    }
    expect(w.exchanges).toEqual([])
    const s = await startOf(w)
    w.down = true
    expect(await A.port.trust.openLogin(s.link)).toEqual({ kind: 'refused', reason: 'log-unavailable' })
    w.down = false
    const request = requestOf(await A.port.trust.openLogin(s.link))
    // the window closes between the page and the tap: nothing is decided and nothing is sent
    clock.set(s.expiresAt + 120_000)
    expect(await A.port.trust.confirmLogin(request.id, BOTH)).toEqual({ kind: 'undecided', code: 'outside-window' })
    expect(w.posts()).toEqual([])
    expect((await A.port.trust.openLogin(s.link)).kind).toBe('refused')
  })

  it('the profile changes after the request was shown: nothing is sent, and the request opens again with the new name', async () => {
    const { w, A } = await world()
    const s = await startOf(w)
    const request = requestOf(await A.port.trust.openLogin(s.link))
    expect((await A.port.trust.setProfile({ name: 'Anton T.' }).done).ok).toBe(true)
    expect(await A.port.trust.confirmLogin(request.id, BOTH)).toEqual({ kind: 'undecided', code: 'profile-changed' })
    expect(w.posts()).toEqual([])
    const again = requestOf(await A.port.trust.openLogin(s.link))
    expect(again.profile).toEqual({ name: 'Anton T.' })
    expect(again.id).not.toBe(request.id)
    expect(await A.port.trust.confirmLogin(again.id, BOTH)).toEqual({ kind: 'replied', status: 200 })
    expect(await w.service.collect(s.attempt, { binding: 'cookie' })).toMatchObject({ kind: 'login', name: 'Anton T.' })
  })

  it('a locked app opens nothing and decides nothing; an id of the opening before is good for nothing after it', async () => {
    const { w, A } = await world()
    const s = await startOf(w)
    const request = requestOf(await A.port.trust.openLogin(s.link))
    await A.port.runtime.lock('user')
    expect(await A.port.trust.openLogin(s.link)).toEqual({ kind: 'refused', reason: 'closed' })
    expect(await A.port.trust.confirmLogin(request.id, BOTH)).toEqual({ kind: 'undecided', code: 'closed' })
    expect(await A.port.trust.logins()).toEqual({ ok: false, error: { kind: 'locked' } })
    expect((await A.port.runtime.unlock.passphrase(secret('harness passphrase'))).ok).toBe(true)
    expect((await A.port.runtime.unlock.open()).ok).toBe(true)
    expect(await A.port.trust.confirmLogin(request.id, BOTH)).toEqual({ kind: 'undecided', code: 'unknown-request' })
    expect(w.posts()).toEqual([])
    // the request is as open as before
    const again = requestOf(await A.port.trust.openLogin(s.link))
    expect(await A.port.trust.confirmLogin(again.id, BOTH)).toEqual({ kind: 'replied', status: 200 })
  })
})

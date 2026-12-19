// @vitest-environment node
// A shown code is the act's result, returned before the sync that follows its `done` (session.ts finishOk):
// the verify flow takes the code from the result, never from the read models. Two ways show a code: the
// connection ceremony (sharedConnectShow; its wire opens from the commit's events, apart from the sync) and the
// card of encounter-scan (its N in `displayed`, announced at the carrier before the result returns). Each test
// holds the first sync that starts after the act's `done` is written.
import { describe, expect, it, vi } from 'vitest'
import type { AppPort, CardRef, Loadable, ReadStore } from '../../src/port'
import type { Decision } from '../../src/port/models'
import { CARRIER_TICK_MS, type MediatorCarrier, type PerfProbe } from '../../src/adapters/rltp'
import { challengeEnd, type CustodyLease, type DisplayedCard } from '../../src/adapters/rltp/transport'
import { virtualClock } from '../../src/platform/fake'
import { verify, verifyStart, type VerifyEvent, type VerifyState } from '../../src/flows/verify'
import { createFlowRunner, type FlowRunner } from '../../src/hooks/flow-runner'
import { bundleEvent, verifyExecutor, verifyLifetime } from '../../src/hooks/verify'
import { flowAsks, incomingEntries, incomingExecutor } from '../../src/hooks/incoming'
import { incoming, incomingStart, type IncomingEvent, type IncomingState } from '../../src/flows/incoming'
import { LOOPBACK_PHRASES, loopbackDevice, type LoopbackDevice } from '../../harness/loopback'
import { mediatorDouble, phoneNet } from '../../harness/mediator-double'
import { gate, heldViews } from './hold-holder-views'

vi.mock('@real-life/trust-protocol', async (orig) => (await import('./hold-holder-views')).withHeldViews(await orig()))

const decisionsOf = (d: LoopbackDevice): readonly Decision[] => {
  const v = (d.port.stores.decisions as ReadStore<Loadable<readonly Decision[]>>).get()
  return v.status === 'ready' ? v.value : []
}

/** two phones over the mediator double; B shows the code. The probe of B only notes when an act's
 *  projections and `done` are written (`finish.write` ended) */
async function world(ceremony: 'shared-connect' | 'card', opts: { offline?: boolean } = {}) {
  heldViews.afterViews = null
  heldViews.provenance = null
  const med = mediatorDouble()
  // the double issues tokens on its own (real) clock: the device clock starts at the real time
  const clock = virtualClock(Date.now(), 'UTC')
  let written = 0
  /** runs once when the next `finish.write` ends, right after the act's `done` is written */
  const after = { written: null as null | (() => void) }
  const probe: PerfProbe = {
    count: () => undefined,
    span: (name) => () => {
      if (name !== 'finish.write') return
      written++
      const f = after.written
      after.written = null
      f?.()
    },
  }
  /** what B's session handed its lease to listen at, in order */
  const displays: (readonly DisplayedCard[])[] = []
  const wrap = (t: unknown) => {
    const real = t as MediatorCarrier
    return {
      ...real,
      lease(): CustodyLease {
        const l = real.lease()
        return {
          ...l,
          display(cards) {
            displays.push(cards)
            l.display(cards)
          },
        }
      },
    } as MediatorCarrier
  }
  const netB = phoneNet(med.net)
  const a = heldViews.created
  const A = await loopbackDevice({ carrier: { mediator: { did: med.did, net: phoneNet(med.net).net } }, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 201, ceremony })
  const b = heldViews.created
  const B = await loopbackDevice({ carrier: { mediator: { did: med.did, net: netB.net } }, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 207, ceremony, perf: probe, wrap: wrap as never })
  if (opts.offline) {
    netB.setOnline(false)
    B.platform.network.set('offline')
  }
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await med.settled()
      await A.port.session()?.idle()
      await B.port.session()?.idle()
      await new Promise((r) => setTimeout(r, 0))
    }
  }
  /** holds B's first sync whose snapshot is read after an act's `done` was written from now on */
  const holdClosing = () => {
    const hold = gate()
    const after = written
    heldViews.afterViews = async (who) => {
      if (who !== b || hold.reached || written === after) return
      await hold.pass()
    }
    return hold
  }
  return { med, clock, A, B, a, b, displays, settle, holdClosing, after }
}

/** the verify flow on a device, fed with the device's bundle as the hook feeds it */
function flow(d: LoopbackDevice, port: AppPort = d.port) {
  const scans = { current: null as AbortController | null }
  const r: FlowRunner<VerifyState, VerifyEvent> = createFlowRunner(verify, verifyStart(), verifyExecutor(port, d.platform, scans, null), d.platform, { lifetime: verifyLifetime })
  const push = () => {
    const e = bundleEvent(port)
    if (e) r.send(e)
  }
  port.stores.contacts.subscribe(push)
  port.stores.decisions.subscribe(push)
  port.stores.connections.subscribe(push)
  port.stores.connectivity.subscribe(push)
  push()
  return {
    state: () => r.get(),
    rows: () => r.rows,
    subscribe: (cb: () => void) => r.subscribe(cb),
    send: (e: VerifyEvent) => r.send(e),
    async until(name: VerifyState['name']) {
      for (let i = 0; i < 400; i++) {
        if (r.get().name === name) return r.get()
        await new Promise((x) => setTimeout(x, 5))
      }
      throw new Error(`verify: expected ${name}, still ${r.get().name}`)
    },
  }
}

type Card = { qr: string; expiresAt: number; card: CardRef | null; compact?: string | null; full?: string }
const cardOf = (s: VerifyState): Card => {
  const c = (s as { card?: Card | null }).card
  if (!c) throw new Error(`no card in ${s.name}`)
  return c
}

/** The shell's queue of incoming questions beside the verify flow, as `useIncoming` (hooks/incoming.ts) and
 *  Shell.tsx run it: the incoming machine over the device's decisions, the card the flow shows (only in
 *  `ready`/`showing`) left out, held while the flow asks itself (`flowAsks`). A change of the flow is applied
 *  after a turn, as a render would: the decisions with the new card first, then the hold, in the order of the
 *  hook's effects. `shownStates`: the queue's state after each such step, what the shell would show. Within
 *  the step at which the flow leaves `ready`, the machine passes through `asking` (the decisions without the
 *  card come before the hold) and is held again in the same step. */
function shellQueue(d: LoopbackDevice, f: ReturnType<typeof flow>) {
  const r: FlowRunner<IncomingState, IncomingEvent> = createFlowRunner(incoming, incomingStart(d.platform.clock.now()), incomingExecutor(d.port, d.platform), d.platform)
  const shownBy = (v: VerifyState | null): CardRef | null => (v && (v.name === 'ready' || v.name === 'showing') ? ((v as { card?: { card?: CardRef | null } | null }).card?.card ?? null) : null)
  let verify: VerifyState | null = f.state()
  let shown = shownBy(verify)
  let held: boolean | null = null
  const states: string[] = []
  const push = () => {
    const entries = incomingEntries(d.port, shown)
    if (entries) r.send({ type: 'decisions', entries, now: d.platform.clock.now() })
  }
  const render = () => {
    const next = shownBy(verify)
    if (next !== shown) {
      shown = next
      push()
    }
    const h = flowAsks(verify)
    if (h !== held) {
      held = h
      r.send({ type: 'hold', on: h })
    }
    states.push(r.get().name)
  }
  d.port.stores.decisions.subscribe(() => {
    push()
    states.push(r.get().name)
  })
  d.port.stores.contacts.subscribe(push)
  let due = false
  f.subscribe(() => {
    verify = f.state()
    if (due) return
    due = true
    setTimeout(() => {
      due = false
      render()
    }, 0)
  })
  push()
  render()
  return {
    state: () => r.get(),
    rows: () => r.rows,
    shown: () => shown,
    shownStates: () => states,
    /** the verify screen closes */
    close() {
      verify = null
      render()
    },
  }
}

describe('a shown code returns before the sync after its done', () => {
  it('(12, 15) the connection ceremony: the flow shows the code while that sync is held; the smaller code follows its wire, not the sync', async () => {
    const w = await world('shared-connect')
    const hold = w.holdClosing()
    const fb = flow(w.B)
    await fb.until('ready')
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    const card = cardOf(fb.state())
    expect(card.full).toMatch(/^https:\/\/web-of-trust\.de\/t#/)
    expect(card.compact).toEqual(expect.any(String))
    expect(card.expiresAt).toBeGreaterThan(w.clock.now())
    expect(card.card).toEqual(expect.any(String))
    // (14, the wire after `done`) the invitation's own wire connects from the commit's events: the smaller
    // rendering of the same invitation, while the sync is still held
    await vi.waitFor(() => expect(cardOf(fb.state()).qr).toBe(card.compact), { timeout: 10_000 })
    expect(hold.reached).toBe(true)
    expect(cardOf(fb.state())).toMatchObject({ card: card.card, full: card.full, expiresAt: card.expiresAt })
    hold.release()
    heldViews.afterViews = null
    await w.settle()
    expect(cardOf(fb.state()).card).toBe(card.card)
  }, 60_000)

  it('(13) an answer to the new code while the read model is still old: asked once, in the verify flow; the shell\'s queue of incoming questions never asks it', async () => {
    const w = await world('shared-connect')
    const hold = w.holdClosing()
    const fb = flow(w.B)
    await fb.until('ready')
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    const card = cardOf(fb.state())
    const queue = shellQueue(w.B, fb)
    const real = heldViews.real.get(w.b)!
    const ceremony = async () => JSON.stringify(((await (real.sharedConnect as () => Promise<readonly { id: string }[]>)()).find((v) => v.id === card.card)) ?? null)
    const before = await ceremony()
    // A reads the code and proposes at once: B's holder takes the proposal while B's sync is held
    expect((await w.A.port.trust.confirmCard(card.qr, 'camera').done).ok).toBe(true)
    await vi.waitFor(async () => expect(await ceremony()).not.toBe(before), { timeout: 10_000 })
    // the read model is still the one from before the proposal
    expect(decisionsOf(w.B).filter((d) => d.kind === 'connect-confirm')).toEqual([])
    expect(fb.state().name).toBe('ready')
    hold.release()
    heldViews.afterViews = null
    await fb.until('connectIncoming')
    await w.settle()
    expect(fb.state()).toMatchObject({ name: 'connectIncoming', name2: 'Al' })
    // the verify flow left `ready`: the shell no longer leaves the card out, the queue is held instead
    expect(queue.shown()).toBeNull()
    expect(queue.state().name).toBe('idle')
    // accepted in the flow; then the flow closes and the queue is released
    fb.send({ type: 'accept' })
    await fb.until('success')
    await w.settle()
    queue.close()
    await w.settle()
    // asked once, by the flow; the queue beside it never showed a question and confirmed nothing
    expect(fb.rows().filter((r) => r === 'ready.bundle.proposed')).toHaveLength(1)
    expect(queue.shownStates().length).toBeGreaterThan(2)
    expect(queue.shownStates().filter((n) => n === 'asking')).toEqual([])
    expect(queue.rows().filter((r) => r === 'asking.confirm')).toEqual([])
    expect(queue.state().name).toBe('idle')
    expect(decisionsOf(w.B).filter((d) => d.kind === 'connect-confirm' && d.state === 'open')).toEqual([])
  }, 60_000)

  it('(14, offline) a phone without a carrier: the full code of the same invitation, while that sync is held and after it', async () => {
    const w = await world('shared-connect', { offline: true })
    const hold = w.holdClosing()
    const fb = flow(w.B)
    await fb.until('ready')
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    const card = cardOf(fb.state())
    expect(card.qr).toBe(card.full)
    hold.release()
    heldViews.afterViews = null
    for (let i = 0; i < 3; i++) {
      w.clock.advance(CARRIER_TICK_MS)
      await w.settle()
    }
    expect(cardOf(fb.state())).toMatchObject({ card: card.card, qr: card.full })
    expect(fb.rows()).not.toContain('ready.compact')
  }, 60_000)

  it('(12, 15) the card of encounter-scan: its instance is announced at the carrier before the result returns, while that sync is held', async () => {
    const w = await world('card')
    const hold = w.holdClosing()
    let atResult: (readonly DisplayedCard[])[] = []
    const shown = await w.B.port.trust.showCard().done.then((r) => {
      atResult = [...w.displays]
      return r
    })
    if (!shown.ok) throw new Error('show')
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    expect(shown.value.qr).toEqual(expect.any(String))
    expect(shown.value.expiresAt).toBeGreaterThan(w.clock.now())
    // the card's instance is its N: the lease listened for it when the result came
    expect(shown.value.card).toEqual(expect.any(String))
    expect(atResult.at(-1)?.map((c) => c.nonce)).toContain(shown.value.card)
    hold.release()
    heldViews.afterViews = null
    await w.settle()
  }, 60_000)

  it('(12, 15) the card of encounter-scan: a card shown before ends while the next one is shown; the next is announced and returned while the sync after its done is held', async () => {
    const w = await world('card')
    const first = await w.B.port.trust.showCard().done
    if (!first.ok) throw new Error('show')
    await w.settle()
    const earlier = w.displays.at(-1)?.find((c) => c.nonce === first.value.card)
    if (!earlier) throw new Error('the first card was not announced')
    // the first card is open one millisecond more: the next show keeps it with its done
    w.clock.advance(challengeEnd(earlier) - 1 - w.clock.now())
    await w.settle()
    const hold = w.holdClosing()
    // right after the next done is written the first card ends: the announcement finds it ended
    w.after.written = () => w.clock.advance(2)
    let atResult: (readonly DisplayedCard[])[] | null = null
    const next = w.B.port.trust.showCard().done.then((r) => {
      atResult = [...w.displays]
      return r
    })
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    // the result comes while that sync is held, with the new card announced and the ended one no more
    await vi.waitFor(() => expect(atResult).not.toBeNull(), { timeout: 5000 })
    const shown = await next
    if (!shown.ok) throw new Error('show again')
    const nonces = atResult!.at(-1)?.map((c) => c.nonce) ?? []
    expect(nonces).toContain(shown.value.card)
    expect(nonces).not.toContain(first.value.card)
    hold.release()
    heldViews.afterViews = null
    await w.settle()
  }, 60_000)
})

// The message as a person sends it (harness/send-visible.tsx, the `visible` of the message in
// harness.html?measure=gestures): A's real conversation screen, the text typed into the composer and the
// send button tapped, over the mediator double. The tap sends one command through useDraft, the text shows
// in the thread with the phase the model gives it, `visible` is taken, and each shown phase is marked on
// the probe's timeline. WOT_TIMELINE=1 prints what the screen showed and when, beside `done`.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationKey } from '../../src/port'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type LoopbackDevice } from '../../harness/loopback'
import { mediatorDouble, phoneNet } from '../../harness/mediator-double'
import { CARRIER_TICK_MS, createPerfProbe } from '../../src/adapters/rltp'
import { timelineText, untilCalm } from '../../harness/gesture-timing'
import { conversationScreen } from '../../harness/send-visible'

const T0 = Date.parse('2026-12-20T10:00:00Z')
const views: HTMLElement[] = []
afterEach(() => {
  for (const v of views.splice(0)) v.remove()
})

async function world() {
  const med = mediatorDouble()
  const clock = virtualClock(T0, 'UTC')
  const probe = createPerfProbe()
  const phones: LoopbackDevice[] = []
  const make = async (id: string, words: string, seed: number, measured: boolean) => {
    const net = phoneNet(med.net)
    const d = await loopbackDevice({ carrier: { mediator: { did: med.did, net: net.net } }, id, name: id, words, clock, seed, ceremony: 'shared-connect', ...(measured ? { perf: probe } : {}) })
    phones.push(d)
    return d
  }
  const busy = (d: LoopbackDevice) => {
    const s = d.port.session()
    return (s?.transportBusy() ?? 0) + (s?.timerBusy() ?? 0) + (s?.holderBusy() ?? 0)
  }
  const settle = async () => {
    let last = ''
    await untilCalm(
      async () => {
        await med.settled()
        for (const p of phones) await p.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      },
      () => {
        const now = JSON.stringify(phones.map((p) => p.port.session()?.models()?.revision))
        const calm = phones.every((p) => busy(p) === 0) && now === last
        last = now
        return calm
      },
      2000,
      'the phones',
    )
  }
  const A = await make('A', LOOPBACK_PHRASES[0], 31, true)
  const P = await make('P', LOOPBACK_PHRASES[1], 47, false)
  const { bAtA } = await meetOverCeremony(A, P, settle)
  for (let t = 0; t < 3; t++) {
    clock.advance(CARRIER_TICK_MS)
    await settle()
  }
  return { A, clock, probe, settle, key: `c:${bAtA}` as ConversationKey }
}

describe('the sent message on the real conversation screen', () => {
  it('one tap sends one command; the text shows in the thread, visible is taken, the shown phases are on the timeline', { timeout: 120_000 }, async () => {
    const w = await world()
    for (const n of [1, 2]) {
      const view = document.createElement('div')
      document.body.append(view)
      views.push(view)
      // a minute apart, as two messages a person writes: two own messages of the same millisecond have no
      // fixed order in the thread, and the delivery line stands under the last of the run
      w.clock.advance(60_000)
      const text = `measured message ${n}`
      const screen = await conversationScreen(w.A, w.key, view, text, w.probe)
      try {
        await w.settle()
        w.probe.reset()
        w.probe.mark('gesture.start')
        const start = performance.now()
        const r = await screen.tap()
        const done = performance.now() - start
        w.probe.mark('gesture.done', r.ok ? 'ok' : 'failed')
        expect(r.ok).toBe(true)
        await w.settle()
        // the screen renders the model of rest on its own turn: until it shows the receipt (its delivery line
        // under the message), bounded
        await vi.waitFor(() => expect(view.textContent).toMatch(new RegExp(`${text}\\d\\d:\\d\\d · Delivered ✓✓$`)), { timeout: 5000, interval: 10 })
        await vi.waitFor(() => expect(w.probe.snapshot().timeline.filter((e) => e.name === 'ui.message.phase').at(-1)?.detail).toBe('delivered'), { timeout: 5000, interval: 10 })
        w.probe.mark('gesture.rest')
        const seen = screen.seen()
        expect(seen.visible).toBeDefined()
        const visible = seen.visible! - start
        const t = w.probe.snapshot().timeline
        const shownPhases = t.filter((e) => e.name === 'ui.message.phase').map((e) => e.detail)
        if (process.env.WOT_TIMELINE === '1')
          process.stderr.write(`\nsend ${n}: done ${done.toFixed(0)} ms, visible ${visible.toFixed(0)} ms, shown ${seen.phase}; phases ${shownPhases.join(' > ')}\n${timelineText(t, 0, 'gesture.rest').filter((l) => /ui\.|gesture\.|act\.|sync\.ask|publish\.end|finish\./.test(l)).join('\n')}\n`)
        // the first shown phase is the one at visible, then every change, ending delivered at rest
        expect(shownPhases[0]).toBe(seen.phase)
        expect(shownPhases.at(-1)).toBe('delivered')
        expect(t.some((e) => e.name === 'ui.message.visible')).toBe(true)
        // the composer emptied once the journal took the text
        expect(view.querySelector<HTMLInputElement>('input[aria-label^="Message"]')!.value).toBe('')
      } finally {
        screen.remove()
      }
    }
  })
})

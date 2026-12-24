// The result text of harness.html?measure=gestures (gesture-measure.tsx resultText): the message has a
// `visible` row beside `done`, the phase shown at visible, and each run says it; the timelines of the first
// and the last run of a gesture with the commit table under the message's.
import { describe, expect, it } from 'vitest'
import { resultText } from '../../harness/gesture-measure'
import type { PerfSnapshot } from '../../src/adapters/rltp'

const snap = (timeline: PerfSnapshot['timeline'] = []): PerfSnapshot => ({ counts: { 'store.commit': 1 }, spans: {}, last: {}, timeline, dropped: 0 })
const send = (n: number, visible: number, phase: string) => {
  const t = [
    { at: 0, name: 'gesture.start', detail: `send message #${n}` },
    { at: 5, name: 'store.commit.start', detail: 'in #1 act send sendMessage' },
    { at: 9, name: 'store.commit.end', detail: '' },
    { at: visible, name: 'ui.message.visible', detail: phase },
    { at: 50, name: 'gesture.done', detail: 'ok' },
    { at: 90, name: 'gesture.rest', detail: '' },
  ]
  return { label: `send message #${n}`, where: 'online' as const, ms: 50, block: 3, visible, visiblePhase: phase, atDone: snap(t.slice(0, 5)), atRest: snap(t) }
}

describe('the result text', () => {
  it('the message: visible beside done, the phase shown, the timelines of the first and the last run with the commit table', () => {
    const text = resultText(
      { outcome: { counts: { peers: 3, msgs: 1, pending: 0 }, holder: 'one', source: ['stock: built in this run, setup 1.0 s'], open: { ms: 12, block: 4, restMs: 30, atDone: { ...snap(), counts: { 'store.read': 2 } }, atRest: snap([{ at: 0, name: 'open.start', detail: '' }, { at: 30, name: 'open.rest', detail: '' }]) }, setupMs: 1000, stock: [], gestures: [{ name: 'send message', note: 'n', runs: [send(1, 20, 'committing'), send(2, 30, 'committing'), send(3, 40, 'submitted')] }] }, cleanup: [] },
      { peers: 3, msgs: 1, pending: 0, realIdb: false, memoryReads: false, userAgent: 'x', cores: 1, at: 'now', build: '' },
    ).split('\n')
    expect(text).toContain('  done     12 ms, longest block 4 ms; until rest 30 ms')
    expect(text).toContain('  until done counts: store.read 2')
    expect(text).toContain('  +30 open.rest')
    expect(text).toContain('holder of A: the one value (holder=one)')
    expect(text).toContain('  online commit chars until done 0, 0, 0; until rest 0, 0, 0')
    expect(text).toContain('  online done     median 50 ms, min 50 ms, max 50 ms; each 50, 50, 50')
    expect(text).toContain('  online visible  median 30 ms, min 20 ms, max 40 ms; each 20, 30, 40')
    expect(text).toContain('  phase shown at visible: committing 2, submitted 1')
    expect(text).toContain('  first run (send message #1): done 50 ms, visible 20 ms (shown: committing), longest block 3 ms')
    expect(text).toContain('send message #3: done 50 ms, visible 40 ms (shown: submitted), longest block 3 ms')
    expect(text).toContain('timeline send message #1:')
    expect(text).toContain('timeline send message #3:')
    expect(text).not.toContain('timeline send message #2:')
    expect(text).toContain('  +20 ui.message.visible committing')
    expect(text).toContain('    1. #1 act send sendMessage | +5 ms | 4 ms | no result | before done')
  })
})

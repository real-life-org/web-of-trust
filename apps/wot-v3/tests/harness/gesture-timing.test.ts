// @vitest-environment node
// The measuring parts of harness.html?measure=gestures (review of #621): the longest block counts the one
// right before the result, the ticker ends also on a throw, a refused command is no measurement, and a run
// that never comes to rest is reported.
import { describe, expect, it } from 'vitest'
import { succeeded, timed, untilCalm } from '../../harness/gesture-timing'

const busyFor = (ms: number) => {
  const end = performance.now() + ms
  while (performance.now() < end) {
    /* the main thread is blocked */
  }
}

describe('gesture timing', () => {
  it('a block right before the result is counted: a 75 ms synchronous task whose promise is already resolved', async () => {
    const r = await timed(() => {
      busyFor(75)
      return Promise.resolve('done')
    })
    expect(r.value).toBe('done')
    expect(r.ms).toBeGreaterThanOrEqual(70)
    expect(r.block).toBeGreaterThanOrEqual(70)
  })

  it('a block between two awaits is counted, a short wait is not taken for one', async () => {
    const r = await timed(async () => {
      await new Promise((res) => setTimeout(res, 20))
      busyFor(60)
      await new Promise((res) => setTimeout(res, 20))
    })
    expect(r.block).toBeGreaterThanOrEqual(55)
    expect(r.block).toBeLessThan(r.ms)
  })

  it('the ticker ends when the measured function throws', async () => {
    let ticks = 0
    const now = () => (ticks++, performance.now())
    await expect(timed(() => Promise.reject(new Error('boom')), now)).rejects.toThrow('boom')
    const after = ticks
    await new Promise((res) => setTimeout(res, 30))
    expect(ticks).toBe(after)
  })

  it('a refused command is no measurement: it throws, naming the step', () => {
    expect(succeeded({ ok: true, value: 3 }, 'give trust')).toBe(3)
    expect(() => succeeded({ ok: false, error: { kind: 'refused', code: 'unknown-contact' } }, 'give trust #1')).toThrow(/give trust #1 failed: .*unknown-contact/)
  })

  it('a session that never comes to rest is reported, not measured', async () => {
    let rounds = 0
    await expect(untilCalm(async () => void rounds++, () => false, 50, 'the phones')).rejects.toThrow('the phones: no rest after 50 rounds')
    expect(rounds).toBe(50)
    // rest is two calm rounds in a row
    let n = 0
    await untilCalm(async () => void n++, () => n >= 3, 50, 'x')
    expect(n).toBe(4)
  })
})

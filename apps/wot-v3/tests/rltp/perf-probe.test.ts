// @vitest-environment node
// The measuring probe of the adapter (perf.ts): counters, spans, reset, and a span that ends when the
// measured part throws.
import { describe, expect, it } from 'vitest'
import { createPerfProbe, inSpan } from '../../src/adapters/rltp/perf'

const clock = () => {
  let t = 0
  return { now: () => t, advance: (ms: number) => void (t += ms) }
}

describe('perf probe', () => {
  it('counts by name, by 1 or by n, and keeps the last n per counter', () => {
    const p = createPerfProbe(() => 0)
    p.count('store.read')
    p.count('store.read')
    p.count('store.commit.bytes', 300)
    p.count('store.commit.bytes', 120)
    const s = p.snapshot()
    expect(s.counts).toEqual({ 'store.read': 2, 'store.commit.bytes': 420 })
    expect(s.last['store.commit.bytes']).toBe(120)
  })

  it('a span adds its duration once, also when its end is called twice', () => {
    const c = clock()
    const p = createPerfProbe(c.now)
    const end = p.span('sync')
    c.advance(5)
    end()
    end()
    const other = p.span('sync')
    c.advance(2)
    other()
    expect(p.snapshot().spans).toEqual({ sync: { n: 2, ms: 7 } })
  })

  it('reset empties everything; a span started before it adds nothing after it', () => {
    const c = clock()
    const p = createPerfProbe(c.now)
    p.count('sync')
    const end = p.span('sync')
    p.reset()
    c.advance(4)
    end()
    expect(p.snapshot()).toEqual({ counts: {}, spans: {}, last: {} })
  })

  it('a snapshot does not change with later counts', () => {
    const p = createPerfProbe(() => 0)
    p.count('a')
    const s = p.snapshot()
    p.count('a')
    expect(s.counts.a).toBe(1)
  })

  it('a span ends when the measured part throws, with finally or inSpan', async () => {
    const c = clock()
    const p = createPerfProbe(c.now)
    const end = p.span('act')
    try {
      c.advance(3)
      throw new Error('boom')
    } catch {
      // the caller's failure
    } finally {
      end()
    }
    await expect(
      inSpan(p, 'act', async () => {
        c.advance(2)
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(p.snapshot().spans.act).toEqual({ n: 2, ms: 5 })
  })

  it('without a probe inSpan only runs the function', async () => {
    await expect(inSpan(undefined, 'x', async () => 4)).resolves.toBe(4)
  })
})

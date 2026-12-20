// @vitest-environment node
// The measuring probe of the adapter (perf.ts): counters, spans, reset, a span that ends when the
// measured part throws, and the timeline: events in order with their offsets, a cap, nothing without a
// probe; the gate's holder calls on it, and the attribution of a step to the call whose method the
// holder's queue runs, also when calls overlap.
import { describe, expect, it } from 'vitest'
import { createPerfProbe, inSpan, mark, startSpan, type PerfProbe } from '../../src/adapters/rltp/perf'
import { createGate } from '../../src/adapters/rltp/gate'

const clock = () => {
  let t = 0
  return { now: () => t, advance: (ms: number) => void (t += ms) }
}

describe('perf probe', () => {
  it('counts by name, by 1 or by n, and keeps the last n per counter', () => {
    const p = createPerfProbe(() => 0)
    p.count('store.read')
    p.count('store.read')
    p.count('store.commit.chars', 300)
    p.count('store.commit.chars', 120)
    const s = p.snapshot()
    expect(s.counts).toEqual({ 'store.read': 2, 'store.commit.chars': 420 })
    expect(s.last['store.commit.chars']).toBe(120)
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
    expect(p.snapshot()).toEqual({ counts: {}, spans: {}, last: {}, timeline: [], dropped: 0 })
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

  it('the timeline keeps events in order with their offsets from the start of the run; a reset starts it again', () => {
    const c = clock()
    c.advance(100)
    const p = createPerfProbe(c.now)
    c.advance(3)
    p.mark('a', 'one')
    c.advance(4)
    p.mark('b')
    expect(p.snapshot().timeline).toEqual([
      { at: 3, name: 'a', detail: 'one' },
      { at: 7, name: 'b', detail: '' },
    ])
    c.advance(10)
    p.reset()
    c.advance(2)
    p.mark('c')
    expect(p.snapshot().timeline).toEqual([{ at: 2, name: 'c', detail: '' }])
  })

  it('the timeline keeps at most its cap and counts the rest as dropped', () => {
    const p = createPerfProbe(() => 0, 3)
    for (let i = 0; i < 5; i++) p.mark(`e${i}`)
    const s = p.snapshot()
    expect(s.timeline.map((e) => e.name)).toEqual(['e0', 'e1', 'e2'])
    expect(s.dropped).toBe(2)
    p.reset()
    expect(p.snapshot().dropped).toBe(0)
  })

  it('inSpan and startSpan mark start and end on the timeline, a failure too', async () => {
    const c = clock()
    const p = createPerfProbe(c.now)
    await inSpan(p, 'x', async () => void c.advance(2), 'what')
    await expect(inSpan(p, 'y', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    const end = startSpan(p, 'z', () => 'lazy')
    c.advance(1)
    end?.()
    end?.()
    expect(p.snapshot().timeline.map((e) => `${e.at} ${e.name} ${e.detail}`)).toEqual(['0 x.start what', '2 x.end ', '2 y.start ', '2 y.end failed', '2 z.start lazy', '3 z.end '])
  })

  it('without a probe, or with a probe without a timeline, nothing is marked and no detail is computed', async () => {
    let computed = 0
    const detail = () => {
      computed++
      return 'd'
    }
    mark(undefined, 'a', detail)
    expect(startSpan(undefined, 'a', detail)).toBeUndefined()
    await inSpan(undefined, 'a', async () => 1, detail)
    const counting: PerfProbe = { count: () => undefined, span: () => () => undefined }
    mark(counting, 'a', detail)
    await inSpan(counting, 'a', async () => 1, detail)
    expect(computed).toBe(0)
  })

  it('a gate without a timeline hands fn the holder itself and attributes nothing', async () => {
    const holder = { m: async () => 1 }
    const counting: PerfProbe = { count: () => undefined, span: () => () => undefined }
    for (const g of [createGate(holder, 1), createGate(holder, 1, counting)]) {
      let seen: unknown = null
      await g.run(async (h) => {
        seen = h
        return h.m()
      }, 'label')
      expect(seen).toBe(holder)
      expect(g.inHolder()).toBeNull()
    }
  })

  it('a gate marks each call with its number and label, and the end names the holder methods it called', async () => {
    const p = createPerfProbe(() => 0)
    const holder = { a: async () => 1, b: () => 2 }
    const g = createGate(holder, 1, p)
    await g.run(async (h) => (await h.a()) + h.b(), 'act send')
    await g.run(async () => 0)
    expect(p.snapshot().timeline.map((e) => `${e.name} ${e.detail}`)).toEqual(['call.start #1 act send', 'call.end #1 act send ok [a, b]', 'call.start #2 unlabelled', 'call.end #2 unlabelled ok []'])
  })

  it('overlapping calls: a step is attributed to the call whose method the holder queue runs, in the order the methods were called', async () => {
    // a holder like the library's: each method puts one step into one queue when called; a step "commits"
    // through the store, which asks the gate whom the step belongs to
    const p = createPerfProbe(() => 0)
    const owners: string[] = []
    let chain: Promise<unknown> = Promise.resolve()
    const step = (ticks: number, commits: boolean) => {
      const r = chain.then(async () => {
        for (let i = 0; i < ticks; i++) await new Promise((res) => setTimeout(res, 0))
        if (commits) owners.push(g.inHolder() ?? 'none')
        return 1
      })
      chain = r
      return r
    }
    const holder = { act: () => step(3, true), views: () => step(1, false), report: () => step(2, true) }
    const g = createGate(holder, 1, p)
    // the act's call stays open after its step (it waits for something else); the views and the report
    // are called while it runs
    const act = g.run(async (h) => {
      await h.act()
      await new Promise((res) => setTimeout(res, 20))
      return 0
    }, 'act send')
    const views = g.run((h) => h.views(), 'sync views')
    const report = g.run((h) => h.report(), 'transport report')
    await Promise.all([act, views, report])
    expect(owners).toEqual(['#1 act send act (2 queued behind)', '#3 transport report report'])
    expect(g.inHolder()).toBeNull()
  })
})

// harness.html?measure=gestures&holder=one|rows: the parameter, and that it reaches the holder A is measured on,
// for a stock built in the run, restored and grown (the page's own `run`, in memory). The result names the holder.
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { resultText, run, type Options, type Outcome, type StockIo } from '../../harness/gesture-measure'
import { measureHolder } from '../../harness/gesture-timing'

describe('the parameter', () => {
  const parse = (q: string) => measureHolder(new URLSearchParams(q))
  it('one when absent, one and rows as given', () => {
    expect(parse('measure=gestures')).toBe('one')
    expect(parse('holder=one')).toBe('one')
    expect(parse('holder=rows')).toBe('rows')
  })
  it.each(['holder=', 'holder=row', 'holder=Rows', 'holder=two', 'holder=rows&holder=one'])('%s is refused, never the default', (q) => {
    expect(() => parse(q)).toThrow(/holder=.*holder=one or holder=rows/)
  })
})

const opts = (x: Partial<Options>): Options => ({ peers: 2, msgs: 1, pending: 1, realIdb: false, memoryReads: true, only: true, ...x })

/** the page's run on `lines` (a snapshot) or on a stock it builds; what it handed out as a snapshot */
async function runOn(o: Options, lines: readonly string[] = []): Promise<{ outcome: Outcome; out: string[][] }> {
  const out: string[][] = []
  const io: StockIo = {
    async take(reader) {
      for (const l of lines) await reader.push(l)
      return reader.end()
    },
    async give(g) {
      const got: string[] = []
      for await (const l of g) got.push(l)
      out.push(got)
    },
  }
  return { outcome: await run(o, null, null, () => undefined, () => undefined, io), out }
}

/** what the measured opening did, by the counters only one of the two stores writes */
const store = (o: Outcome) => ({
  recordStoreReads: (o.open.atRest.counts['store.read.head'] ?? 0) > 0,
  oneValueParses: (o.open.atRest.counts['store.parse'] ?? 0) > 0,
})
const ROWS = { recordStoreReads: true, oneValueParses: false }
const ONE = { recordStoreReads: false, oneValueParses: true }

it('the measured A is opened on the holder asked for, after a build, a restore and a growth; a snapshot is always of the one value', async () => {
  const built = await runOn(opts({ holder: 'rows', save: true }))
  expect(built.outcome.holder).toBe('rows')
  expect(store(built.outcome)).toEqual(ROWS)
  // the copy is no part of the measured opening
  expect(built.outcome.open.atRest.timeline.map((e) => e.name)).not.toContain('rows.convert')
  expect(built.outcome.source.join('\n')).toMatch(/copied into rows/)
  expect(resultText({ outcome: built.outcome, cleanup: [] }, { ...opts({}), userAgent: 'x', cores: 1, at: 'now', build: '' })).toContain('holder of A: rows over the IndexedDB record store (holder=rows)')

  const snapshot = built.out[0]!
  for (const holder of [undefined, 'one'] as const) {
    const { outcome } = await runOn(opts({ stock: 's', ...(holder ? { holder } : {}) }), snapshot)
    expect(outcome.holder).toBe('one')
    expect(store(outcome)).toEqual(ONE)
    expect(outcome.source.join('\n')).not.toMatch(/rows/)
  }
  const restored = await runOn(opts({ stock: 's', holder: 'rows' }), snapshot)
  expect(restored.outcome.holder).toBe('rows')
  expect(store(restored.outcome)).toEqual(ROWS)
  expect(restored.outcome.counts).toEqual(built.outcome.counts)

  // grown on the one value, so what it hands out is a whole snapshot; measured on rows
  const grown = await runOn(opts({ stock: 's', holder: 'rows', grow: 3, save: true }), snapshot)
  expect(grown.outcome.holder).toBe('rows')
  expect(store(grown.outcome)).toEqual(ROWS)
  expect(grown.outcome.counts).toEqual({ peers: 3, msgs: 1, pending: 1 })
  const again = await runOn(opts({ stock: 's' }), grown.out[0]!)
  expect(again.outcome.counts).toEqual({ peers: 3, msgs: 1, pending: 1 })
}, 120_000)

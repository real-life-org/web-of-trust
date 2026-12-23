// @vitest-environment node
// The stock in numbers (stock-report.ts): the library's field report of the open identity's stored state,
// as the diagnostics share it. Lines of counts and names of rules; nothing that identifies anyone.
import { expect, it, vi } from 'vitest'
import { secret } from '../../src/port'
import { memoryCarrier } from '../../src/adapters/rltp/transport'
import { stockLines } from '../../src/adapters/rltp/stock-report'
import { virtualClock } from '../../src/platform/fake'
import { loopbackDevice, LOOPBACK_PHRASES } from '../../harness/loopback'

it('an open identity reports its stock as lines of counts; a locked one reports nothing', async () => {
  const clock = virtualClock(Date.parse('2026-12-23T10:00:00Z'), 'UTC')
  const A = await loopbackDevice({ carrier: memoryCarrier(), clock, id: 'A', name: 'Ada Example', words: LOOPBACK_PHRASES[0], seed: 26120 })
  try {
    const lines = await A.port.diagnostics.stock()
    expect(lines).not.toBeNull()
    expect(lines![0]).toMatch(/^library \d+\.\d+\.\d+ · codec \d+ \(library writes \d+\) · recognition (active|pending)$/)
    expect(lines![1]).toBe('contacts 0 · relationships 0 (0 of several tuples) · tuples 0 · groups 1')
    expect(lines!.at(-1)).toBe('violations: none')
    // nothing that names anyone: no identifier, no name of the identity
    const text = lines!.join('\n')
    expect(text).not.toMatch(/did:|urn:|z6M|Ada/)
    await A.port.runtime.lock('user')
    expect(await A.port.diagnostics.stock()).toBeNull()
  } finally {
    await A.port.runtime.lock('user')
  }
})

it.each([
  ['the identity is locked', false],
  ['the identity is locked and opened again', true],
])('a report that returns after %s is not handed out', async (_, reopen) => {
  const clock = virtualClock(Date.parse('2026-12-23T10:00:00Z'), 'UTC')
  const A = await loopbackDevice({ carrier: memoryCarrier(), clock, id: 'A', name: 'Ada Example', words: LOOPBACK_PHRASES[0], seed: 26121 })
  try {
    const s = A.port.session()!
    const real = await s.stockReport()
    expect(real).toHaveLength(6)
    // the session's report is held until released: it returns the lines it read, late
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const spy = vi.spyOn(s, 'stockReport').mockImplementation(async () => (await held, real))
    const asked = A.port.diagnostics.stock()
    await A.port.runtime.lock('user')
    expect(A.port.session()).toBeNull()
    if (reopen) {
      expect((await A.port.runtime.unlock.passphrase(secret('harness passphrase'))).ok).toBe(true)
      expect((await A.port.runtime.unlock.open()).ok).toBe(true)
      expect(A.port.session()).not.toBe(s)
    }
    release()
    expect(await asked).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)
    // the opening in use now reports its own
    if (reopen) expect(await A.port.diagnostics.stock()).toEqual(real)
  } finally {
    await A.port.runtime.lock('user')
  }
})

it('zero counts of duties, pairs and violations are left out; a broken rule is named with its count', () => {
  const zero = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>
  const duties = { ...zero(['reissue-mapping', 'class-on', 'profile', 'continuity', 'merge', 'intro-ack', 'rotation', 'other'] as const), merge: 2 }
  const pairs = { ...zero(['none', 'hit', 'sent', 'united', 'moot', 'dormant', 'lapsed'] as const), united: 3, sent: 1 }
  const counts = { contacts: 4, relationships: 5, relationshipsOfSeveral: 1, tuples: 6, groups: 2, outbox: 7, effects: 8, acksUnsent: 1, answersDue: 0, duties, prompts: 0, rotations: 0, pairs }
  expect(stockLines({ library: '0.52.0', codec: { library: 16, state: 16 }, recognition: 'active', counts, violations: [{ invariant: 'register', count: 2 }] })).toEqual([
    'library 0.52.0 · codec 16 (library writes 16) · recognition active',
    'contacts 4 · relationships 5 (1 of several tuples) · tuples 6 · groups 2',
    'outbox 7 · effects 8 · acks unsent 1 · answers due 0 · prompts 0 · rotations 0',
    'duties: merge 2',
    'pairs: sent 1, united 3',
    'violations: register 2',
  ])
  const pending = { ...counts, pairs: undefined } as unknown as Omit<typeof counts, 'pairs'>
  expect(stockLines({ library: '0.52.0', codec: { library: 16, state: 16 }, recognition: 'pending', counts: pending, violations: [] }).slice(3)).toEqual(['duties: merge 2', 'violations: none'])
})

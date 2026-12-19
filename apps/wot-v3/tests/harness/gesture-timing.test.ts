// @vitest-environment node
// The measuring parts of harness.html?measure=gestures (review of #621): the longest block counts the one
// right before the result, the ticker ends also on a throw, a refused command is no measurement, and a run
// that never comes to rest is reported. The statistics, the breakdown text, the stock check (a helper
// that always names the same contact is caught) and the cleanup of databases.
import { describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { breakdownText, conversationStock, deleteDatabases, spread, stockProblems, succeeded, timed, untilCalm } from '../../harness/gesture-timing'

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

describe('gesture statistics and stock', () => {
  it('median, minimum and maximum, for odd and even counts and none', () => {
    expect(spread([5, 1, 3])).toEqual({ median: 3, min: 1, max: 5 })
    expect(spread([4, 1, 3, 10])).toEqual({ median: 3.5, min: 1, max: 10 })
    expect(spread([7])).toEqual({ median: 7, min: 7, max: 7 })
    expect(spread([])).toBeNull()
  })

  it('the breakdown names counters and spans in a fixed order', () => {
    expect(breakdownText({ counts: { sync: 2, 'app.write': 1 }, spans: { sync: { n: 2, ms: 12.6 }, act: { n: 1, ms: 3.2 } } })).toEqual([
      'counts: app.write 1, sync 2',
      'spans: act 1× 3 ms, sync 2× 13 ms',
    ])
    expect(breakdownText({ counts: {}, spans: {} })).toEqual(['counts: none', 'spans: none'])
  })

  const msg = (origin: string, phase?: string) => ({ kind: 'message', origin, delivery: phase ? { phase } : null })
  it('a conversation counts received and own messages, and the own ones not delivered by phase', () => {
    const c = conversationStock('k1', [{ kind: 'day' }, msg('received'), msg('this-device', 'delivered'), msg('this-device', 'accepted'), msg('this-device', 'accepted'), { kind: 'system' }])
    expect(c).toEqual({ contact: 'k1', received: 1, sent: 3, undelivered: { accepted: 2 } })
  })

  const expected = { contacts: 2, received: 1, sent: (id: string) => (id === 'off' ? 2 : 1), accepted: (id: string) => (id === 'off' ? 1 : 0) }
  it('the stock holds when every contact has its own conversation with what was built', () => {
    const conversations = [conversationStock('on', [msg('received'), msg('this-device', 'delivered')]), conversationStock('off', [msg('received'), msg('this-device', 'delivered'), msg('this-device', 'accepted')])]
    expect(stockProblems(expected, { contacts: 2, conversations })).toEqual([])
  })

  it('a helper that always names the same contact is caught, as are missing messages and a wrong delivery', () => {
    const same = conversationStock('on', [msg('received'), msg('this-device', 'delivered')])
    expect(stockProblems(expected, { contacts: 2, conversations: [same, same] })).toContain('contact on named twice')
    const refused = conversationStock('on', [msg('received')])
    expect(stockProblems(expected, { contacts: 2, conversations: [refused, conversationStock('off', [msg('received'), msg('this-device', 'delivered'), msg('this-device', 'accepted')])] })).toEqual(['on: 0 messages sent, expected 1'])
    const lost = conversationStock('off', [msg('received'), msg('this-device', 'delivered'), msg('this-device', 'failed')])
    expect(stockProblems(expected, { contacts: 2, conversations: [same, lost] })).toEqual(['off: own messages not delivered failed 1, expected accepted 1'])
    expect(stockProblems(expected, { contacts: 1, conversations: [same] })).toEqual(['1 contacts, expected 2', '1 conversations read, expected 2'])
  })

  it('the cleanup deletes the databases it can and reports one whose connection stays open', async () => {
    const idb = new IDBFactory()
    const open = (name: string) =>
      new Promise<IDBDatabase>((res, rej) => {
        const r = idb.open(name)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
    ;(await open('closed')).close()
    const held = await open('held')
    held.onversionchange = null
    const r = await deleteDatabases(idb, ['closed', 'held'], 100)
    expect(r).toEqual([
      { name: 'closed', result: 'deleted' },
      { name: 'held', result: 'blocked' },
    ])
    held.close()
  })
})

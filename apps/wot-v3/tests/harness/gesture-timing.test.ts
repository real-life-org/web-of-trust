// @vitest-environment node
// The measuring parts of harness.html?measure=gestures (review of #621): the longest block counts the one
// right before the result, the ticker ends also on a throw, a refused command is no measurement, and a run
// that never comes to rest is reported. The statistics, the breakdown text, the stock check (a helper
// that always names the same contact is caught) and the cleanup of databases.
import { describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { breakdownText, phaseTally, commitRows, commitTableText, conversationStock, timelineText, deleteDatabases, spread, spreadText, stockProblems, succeeded, timed, untilCalm, watchVisibility, measureCounts } from '../../harness/gesture-timing'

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

  it('the spread as text: median, minimum, maximum and each value, rounded', () => {
    expect(spreadText([10.4, 30.6, 20])).toBe('median 20 ms, min 10 ms, max 31 ms; each 10, 31, 20')
    expect(spreadText([])).toBeNull()
  })

  let n = 0
  const msg = (origin: string, phase?: string, held?: boolean) => ({ kind: 'message', id: `m${++n}`, origin, delivery: phase ? { phase, ...(held ? { held } : {}) } : null })
  it('a conversation counts received and own messages, and the own ones not delivered by phase and id; held apart', () => {
    const a1 = msg('this-device', 'accepted')
    const a2 = msg('this-device', 'accepted', true)
    const c = conversationStock('k1', [{ kind: 'day' }, msg('received'), msg('this-device', 'delivered'), a1, a2, { kind: 'system' }])
    expect(c).toEqual({ contact: 'k1', received: 1, sent: 3, undelivered: { accepted: 1, 'accepted.held': 1 }, undeliveredIds: [a1.id, a2.id] })
  })

  const pend = msg('this-device', 'accepted')
  const expected = { contacts: 2, received: 1, sent: (id: string) => (id === 'off' ? 2 : 1), accepted: (id: string) => (id === 'off' ? 1 : 0), open: [pend.id] }
  const on = conversationStock('on', [msg('received'), msg('this-device', 'delivered')])
  const off = conversationStock('off', [msg('received'), msg('this-device', 'delivered'), pend])
  it('the stock holds when every contact has its own conversation with what was built', () => {
    expect(stockProblems(expected, { contacts: 2, conversations: [on, off], pendingOut: 1 })).toEqual([])
  })

  it('a helper that always names the same contact is caught, as are missing messages and a wrong delivery', () => {
    expect(stockProblems(expected, { contacts: 2, conversations: [on, on], pendingOut: 1 })).toContain('contact on named twice')
    const refused = conversationStock('on', [msg('received')])
    expect(stockProblems(expected, { contacts: 2, conversations: [refused, off], pendingOut: 1 })).toEqual(['on: 0 messages sent, expected 1'])
    const failed = msg('this-device', 'failed')
    const lost = conversationStock('off', [msg('received'), msg('this-device', 'delivered'), failed])
    expect(stockProblems(expected, { contacts: 2, conversations: [on, lost], pendingOut: 1 })).toEqual([
      'off: own messages not delivered failed 1, expected accepted 1',
      `not delivered but not sent while offline: ${failed.id}`,
      `sent while offline but not open: ${pend.id}`,
    ])
    expect(stockProblems(expected, { contacts: 1, conversations: [on], pendingOut: 1 })).toContain('1 contacts, expected 2')
  })

  it('the open messages are the ones sent while offline, by id, not just as many; held is not accepted', () => {
    // an older message still open and the offline one delivered: counts and phases agree, ids do not
    const older = msg('this-device', 'accepted')
    const swapped = conversationStock('off', [msg('received'), older, msg('this-device', 'delivered')])
    expect(stockProblems(expected, { contacts: 2, conversations: [on, swapped], pendingOut: 1 })).toEqual([
      `not delivered but not sent while offline: ${older.id}`,
      `sent while offline but not open: ${pend.id}`,
    ])
    const held = msg('this-device', 'accepted', true)
    const heldStock = conversationStock('off', [msg('received'), msg('this-device', 'delivered'), held])
    expect(stockProblems({ ...expected, open: [held.id] }, { contacts: 2, conversations: [on, heldStock], pendingOut: 1 })).toEqual([
      'off: own messages not delivered accepted.held 1, expected accepted 1',
    ])
  })

  it("the sync's own count of open messages must match", () => {
    expect(stockProblems(expected, { contacts: 2, conversations: [on, off], pendingOut: 0 })).toEqual(['the last sync held 0 open messages, expected 1'])
    expect(stockProblems(expected, { contacts: 2, conversations: [on, off], pendingOut: undefined })).toEqual(['the last sync held no count of open messages, expected 1'])
  })

  it('the cleanup deletes the named databases only, and reports one whose connection stays open', async () => {
    const idb = new IDBFactory()
    const open = (name: string) =>
      new Promise<IDBDatabase>((res, rej) => {
        const r = idb.open(name)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
    ;(await open('closed')).close()
    ;(await open('another-app')).close()
    const held = await open('held')
    held.onversionchange = null
    const r = await deleteDatabases(idb, ['closed', 'held'], 100)
    expect(r).toEqual([
      { name: 'closed', result: 'deleted' },
      { name: 'held', result: 'blocked' },
    ])
    held.close()
    expect((await idb.databases()).map((d) => d.name)).toContain('another-app')
  })

  it('a page hidden during the run is counted, also one hidden from the start; a visible one is not', () => {
    const page = (state: string) => {
      const t = new EventTarget()
      const doc = { visibilityState: state, addEventListener: t.addEventListener.bind(t), removeEventListener: t.removeEventListener.bind(t) }
      return { doc, fire: (next: string) => ((doc.visibilityState = next), t.dispatchEvent(new Event('visibilitychange'))) }
    }
    const a = page('visible')
    const wa = watchVisibility(a.doc as never)
    expect(wa.hidden()).toBe(0)
    a.fire('hidden')
    a.fire('visible')
    a.fire('hidden')
    expect(wa.hidden()).toBe(2)
    wa.stop()
    a.fire('visible')
    a.fire('hidden')
    expect(wa.hidden()).toBe(2)
    expect(watchVisibility(page('hidden').doc as never).hidden()).toBe(1)
  })

  it('the counts of the query are whole numbers within their bounds, or the run is refused', () => {
    const c = (query: string) => measureCounts(new URLSearchParams(query))
    expect(c('')).toEqual({ peers: 8, msgs: 10, pending: 0 })
    expect(c('peers=30&msgs=5&pending=5')).toEqual({ peers: 30, msgs: 5, pending: 5 })
    expect(c('peers=1&msgs=0&pending=1')).toEqual({ peers: 1, msgs: 0, pending: 1 })
    expect(c('peers=1000&msgs=5&pending=5')).toEqual({ peers: 1000, msgs: 5, pending: 5 })
    for (const bad of ['peers=1.5', 'peers=0', 'peers=Infinity', 'peers=abc', 'peers=-3', 'peers=', 'peers=1e3', 'msgs=2.5', 'msgs=Infinity', 'pending=0.5', 'peers=4&pending=5', 'peers=2001']) {
      expect(() => c(bad), bad).toThrow(/a whole number from/)
    }
  })

  it('the timeline text: offsets, events inside holder calls indented by the open calls, cut at `until`, the cap said', () => {
    const t = [
      { at: 0, name: 'gesture.start', detail: 'send message #1' },
      { at: 1.4, name: 'call.start', detail: '#1 act send' },
      { at: 2, name: 'store.read.start', detail: 'in #1 act send sendMessage' },
      { at: 3, name: 'call.start', detail: '#2 sync views' },
      { at: 5, name: 'call.end', detail: '#2 sync views ok [views]' },
      { at: 9.6, name: 'call.end', detail: '#1 act send ok [sendMessage]' },
      { at: 12, name: 'gesture.rest', detail: '' },
      { at: 13, name: 'after', detail: '' },
    ]
    expect(timelineText(t, 2, 'gesture.rest')).toEqual([
      '+0 gesture.start send message #1',
      '+1 call.start #1 act send',
      '  +2 store.read.start in #1 act send sendMessage',
      '  +3 call.start #2 sync views',
      '  +5 call.end #2 sync views ok [views]',
      '+10 call.end #1 act send ok [sendMessage]',
      '+12 gesture.rest',
      "(2 more events not kept: the probe's cap)",
    ])
    expect(timelineText(t)).toHaveLength(8)
  })

  it('the commit rows: each commit with its call, start, duration, what it wrote, and before or after done', () => {
    const t = [
      { at: 10, name: 'store.commit.start', detail: 'in #1 act send sendMessage' },
      { at: 30, name: 'store.commit.result', detail: '500 chars written' },
      { at: 31, name: 'store.commit.end', detail: '' },
      { at: 40, name: 'gesture.done', detail: 'ok' },
      { at: 50, name: 'store.commit.start', detail: 'in #4 transport report delivered report' },
      { at: 70, name: 'store.commit.end', detail: 'failed' },
      { at: 80, name: 'store.commit.start', detail: 'in no holder call' },
    ]
    const rows = commitRows(t)
    expect(rows).toEqual([
      { owner: '#1 act send sendMessage', at: 10, ms: 21, result: '500 chars written', beforeDone: true },
      { owner: '#4 transport report delivered report', at: 50, ms: 20, result: 'no result', beforeDone: false },
      { owner: 'no holder call', at: 80, ms: null, result: 'no result', beforeDone: false },
    ])
    expect(commitTableText(rows)[1]).toBe('  1. #1 act send sendMessage | +10 ms | 21 ms | 500 chars written | before done')
    expect(commitRows(t.filter((e) => e.name !== 'gesture.done'))[0]!.beforeDone).toBeNull()
    expect(commitTableText([])).toEqual(['store commits: none'])
  })

  it('the phases shown at visible, most frequent first; none without', () => {
    expect(phaseTally(['committing', 'submitted', 'committing'])).toBe('committing 2, submitted 1')
    expect(phaseTally([])).toBeNull()
  })
})

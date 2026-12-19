// The take-over's part of "a block ends the wait" (ingest.ts): a message held as not-ready for a person who is
// blocked in the state taken over, or was blocked by a commit taken over with it, is held as blocked; under
// any id of the person; nobody else's.
import { describe, expect, it } from 'vitest'
import { heldByBlock, ingest, type IngestInput } from '../../src/adapters/rltp/ingest'
import { EMPTY_ENCOUNTERS, EMPTY_LEDGER, type MessageLine } from '../../src/adapters/rltp/app-data'

const T = Date.parse('2026-10-15T13:30:00-07:00')

const contact = (id: string, over: Record<string, unknown> = {}) =>
  ({
    commitSeq: '9', id, aliases: [], relationships: [], displayName: id, provenance: 'ceremony', verification: 'mutual',
    trust: { given: false, received: false, paused: false, pending: false }, classes: {}, blocked: false, canMessage: false, ...over,
  }) as never

const waiting = (contactId: string, draftKey: string): MessageLine => ({
  kind: 'message', id: `msg:out:${draftKey}`, key: `c:${contactId}`, at: T, dir: 'out', contactId, text: draftKey, mid: null, replyTo: null,
  sentAt: T, receivedAt: null, digest: null, draftKey, held: 'not-ready', status: { phase: 'held', reason: 'not-ready' },
})

const blockEvent = (contactId: string, blocked: boolean, seq: string) => ({ type: 'contact.blocked', contactId, blocked, eventId: `e${seq}`, commitSeq: seq }) as never

const run = (over: Partial<IngestInput>) =>
  ingest({ commitSeq: '9', now: T, events: [], contacts: [], prompts: [], encounters: EMPTY_ENCOUNTERS, ledger: EMPTY_LEDGER, inbox: [], statuses: [], waiting: [], ...over })
    .lines.filter((l): l is MessageLine => l.kind === 'message')
    .map((l) => [l.id, l.held, l.status])

const BLOCKED = ['blocked', { phase: 'held', reason: 'blocked' }]

describe('the take-over ends the wait of a blocked person’s held messages', () => {
  it('blocked in the state taken over: its held messages, nobody else’s', () => {
    const out = run({ contacts: [contact('bea', { blocked: true }), contact('cem')], waiting: [waiting('bea', 'b1'), waiting('cem', 'c1')] })
    expect(out).toEqual([['msg:out:b1', ...BLOCKED]])
  })

  it('blocked and unblocked by commits taken over together: held as blocked, though the state shows no block', () => {
    const out = run({ contacts: [contact('bea')], events: [blockEvent('bea', true, '8'), blockEvent('bea', false, '9')], waiting: [waiting('bea', 'b1')] })
    expect(out).toEqual([['msg:out:b1', ...BLOCKED]])
  })

  it('an unblock alone ends no wait', () => {
    expect(run({ contacts: [contact('bea')], events: [blockEvent('bea', false, '9')], waiting: [waiting('bea', 'b1')] })).toEqual([])
  })

  it('under an alias of the person: by the state and by the commit, whichever id the commit names', () => {
    const person = contact('bea', { aliases: ['bea-2'], blocked: true })
    expect(run({ contacts: [person], waiting: [waiting('bea-2', 'b2')] })).toEqual([['msg:out:b2', ...BLOCKED]])
    const unblocked = contact('bea', { aliases: ['bea-2'] })
    expect(run({ contacts: [unblocked], events: [blockEvent('bea-2', true, '8'), blockEvent('bea', false, '9')], waiting: [waiting('bea', 'b1'), waiting('bea-2', 'b2')] })).toEqual([
      ['msg:out:b1', ...BLOCKED],
      ['msg:out:b2', ...BLOCKED],
    ])
  })
})

describe('the one reading of which held messages a block ends (heldByBlock, also the block gesture\'s journal)', () => {
  it('own messages held as not-ready, never sent, under any id it is given; nothing else', () => {
    const sent: MessageLine = { ...waiting('bea', 's1'), held: null, digest: 'd1', status: { phase: 'submitted' } }
    const received = { ...waiting('bea', 'r1'), dir: 'in' as const, held: null }
    const already = { ...waiting('bea', 'x1'), held: 'blocked' as const, status: { phase: 'held' as const, reason: 'blocked' as const } }
    const decision = { kind: 'decision', id: 'dec:p', key: 'c:bea', at: T, decision: 'p', of: 'encounter-confirm' }
    const lines = [waiting('bea', 'b1'), waiting('bea-2', 'b2'), waiting('bea-3', 'b3'), waiting('cem', 'c1'), sent, received, already, decision]
    const ids = ['bea', 'bea-2', 'bea-3']
    const out = heldByBlock(lines, (id) => ids.includes(id))
    expect(out.map((l) => [l.id, l.held, l.status])).toEqual([
      ['msg:out:b1', ...BLOCKED],
      ['msg:out:b2', ...BLOCKED],
      ['msg:out:b3', ...BLOCKED],
    ])
    // every other field as it was
    expect(out[1]).toEqual({ ...waiting('bea-2', 'b2'), held: 'blocked', status: { phase: 'held', reason: 'blocked' } })
  })
})

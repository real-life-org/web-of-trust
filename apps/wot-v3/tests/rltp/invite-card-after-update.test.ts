// A tester was invited into a group while the app did not know groups yet: it booked the invitation
// and gave it no card. After the update the groups list showed it and led to the conversation with the
// inviter, where no card stood. An open invitation booked without its card gets the card.
import { expect, it } from 'vitest'
import { ingest } from '../../src/adapters/rltp/ingest'
import { EMPTY_ENCOUNTERS, EMPTY_LEDGER, type Ledger } from '../../src/adapters/rltp/app-data'

const T = Date.parse('2026-12-06T10:00:00Z')
const invite = { commitSeq: '9', id: 'p1', kind: 'group-invite', contactId: 'anton', openedAt: T, groupName: 'Test' } as never
const run = (ledger: Ledger, prompts: unknown[] = [invite]) =>
  ingest({ commitSeq: '9', now: T + 1000, events: [], contacts: [], prompts: prompts as never, encounters: EMPTY_ENCOUNTERS, ledger, inbox: [], statuses: [], waiting: [] })

it('an open invitation an app without groups booked gets its card in the conversation with the inviter', () => {
  const old: Ledger = { ...EMPTY_LEDGER, prompts: { p1: { contactId: 'anton', kind: 'group-invite', openedAt: T } } }
  const out = run(old)
  expect(out.lines).toEqual([{ kind: 'decision', id: 'dec:p1', key: 'c:anton', at: T, decision: 'p1', of: 'group-invite', groupName: 'Test' }])
  // once, not on every pass
  expect(run(out.ledger).lines).toEqual([])
})

it('a new invitation gets its card once; an encounter booked before the mark gets none again', () => {
  const first = run(EMPTY_LEDGER)
  expect(first.lines.map((l) => l.id)).toEqual(['dec:p1'])
  expect(run(first.ledger).lines).toEqual([])
  const encounter = { commitSeq: '9', id: 'e1', kind: 'encounter-confirm', contactId: 'anton', openedAt: T } as never
  const booked: Ledger = { ...EMPTY_LEDGER, prompts: { e1: { contactId: 'anton', kind: 'encounter-confirm', openedAt: T } } }
  expect(run(booked, [encounter]).lines).toEqual([])
})

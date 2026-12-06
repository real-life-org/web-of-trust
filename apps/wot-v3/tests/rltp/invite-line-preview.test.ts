// The inviter's line is the newest in the conversation: the contact list's preview says it with the
// names, as the conversation does, and not with its placeholders (#585).
import { expect, it } from 'vitest'
import { project, type ProjectionInput } from '../../src/adapters/rltp/projection'
import { EMPTY_ENCOUNTERS, orderKey, type LogLine, type MessageLine } from '../../src/adapters/rltp/app-data'
import { previewText } from '../../src/ui/components/preview'
import { de } from '../../src/i18n/de'
import type { Revision } from '../../src/port'

const T = Date.parse('2026-12-06T10:00:00Z')
const contact = { commitSeq: '9', id: 'bea', aliases: [], relationships: [], displayName: 'Bea', provenance: 'ceremony', verification: 'mutual',
  trust: { given: false, received: false, paused: false, pending: false }, classes: {}, blocked: false, canMessage: true } as never
const line: LogLine = { kind: 'system', id: 'sys:invite:g1:bea', key: 'c:bea', at: T, system: 'invited', basis: 'own-act', subject: 'bea', group: 'g1' }
const input = (over: Partial<ProjectionInput> = {}): ProjectionInput => ({
  revision: '1:9:1' as Revision, now: T, timeZone: 'Europe/Berlin', anchorShort: 'id…', contacts: [contact], prompts: [],
  profile: { commitSeq: '9', revision: '1', name: 'Al' } as never, encounters: EMPTY_ENCOUNTERS, displayed: {}, lines: [line], intents: [], reads: {}, shown: {}, ...over,
})
const f = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ''))
const shown = (over: Partial<ProjectionInput> = {}) => previewText(project(input(over)).contacts[0]!.conversation.preview, { t: de, f } as never, { group: false })

it('the preview names the contact and the group', () => {
  expect(shown({ groups: [{ id: 'g1', name: 'Garten', phase: 'member', members: [], pending: [], listed: true, vouchThreshold: '1' }] as never })).toBe('⏳ Du hast Bea in „Garten“ eingeladen')
})

it('without the group\'s name it still names the contact', () => {
  expect(shown()).toBe('⏳ Einladung an Bea gesendet')
})

// ── two contact ids that became one person (#587): every line is read as the entry today ──


const merged = (over: Record<string, unknown> = {}) => ({ ...(contact as object), aliases: ['bea-2'], ...over }) as never
const under = (l: LogLine): LogLine => ({ ...l, key: 'c:bea-2', ...(l.kind === 'system' ? { subject: 'bea-2' } : {}) }) as LogLine
const inMsg: MessageLine = { kind: 'message', id: 'msg:in:1', key: 'c:bea-2', at: T - 60_000, dir: 'in', contactId: 'bea-2', text: 'Hallo', mid: 'm1', replyTo: null,
  sentAt: T - 60_000, receivedAt: T - 60_000, digest: null, draftKey: null, held: null, status: null }
const groups = [{ id: 'g1', name: 'Garten', phase: 'member', members: [], pending: [], listed: true, vouchThreshold: '1' }] as never

it('a line booked under the merged id stands in the entry\'s conversation, names the entry, and the preview says the same name', () => {
  const model = project(input({ contacts: [merged()], lines: [inMsg, under(line)], groups }))
  // one conversation; the merged id opens it too
  expect(model.contacts.map((c) => c.id)).toEqual(['bea'])
  expect(model.conversations.get('c:bea-2')).toBe(model.conversations.get('c:bea'))
  const items = model.conversations.get('c:bea')!.items
  expect(items.filter((i) => i.kind === 'system')).toMatchObject([{ system: 'invitedInto', subject: 'bea', values: { group: 'Garten' } }])
  expect(items.filter((i) => i.kind === 'message')).toMatchObject([{ text: 'Hallo', author: { kind: 'contact', contactId: 'bea', name: 'Bea' } }])
  expect(previewText(model.contacts[0]!.conversation.preview, { t: de, f } as never, { group: false })).toBe('⏳ Du hast Bea in „Garten“ eingeladen')
})

it('a read mark kept under the merged id counts for the entry', () => {
  expect(project(input({ contacts: [merged()], lines: [inMsg] })).contacts[0]!.conversation.unread).toBe(1)
  expect(project(input({ contacts: [merged()], lines: [inMsg], reads: { 'c:bea-2': orderKey(inMsg) } })).contacts[0]!.conversation.unread).toBe(0)
})

it('a block of the entry hides what came in under the merged id', () => {
  const model = project(input({ contacts: [merged({ blocked: true, canMessage: false })], lines: [inMsg] }))
  expect(model.conversations.get('c:bea')!.items.filter((i) => i.kind === 'message')).toEqual([])
  expect(model.contacts[0]!.conversation.unread).toBe(0)
})

// The inviter's line is the newest in the conversation: the contact list's preview says it with the
// names, as the conversation does, and not with its placeholders (#585).
import { expect, it } from 'vitest'
import { project, type ProjectionInput } from '../../src/adapters/rltp/projection'
import { EMPTY_ENCOUNTERS, orderKey, type LogLine, type MessageLine } from '../../src/adapters/rltp/app-data'
import { previewText } from '../../src/ui/components/preview'
import { de } from '../../src/i18n/de'
import type { MessageItem, Revision } from '../../src/port'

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

it('a contact without a name is "Unbenannt" in the preview, as in the conversation (#590)', () => {
  const nameless = { ...(contact as object), displayName: undefined } as never
  expect(shown({ contacts: [nameless] })).toBe(`⏳ Einladung an ${de.contacts.unnamed} gesendet`)
})

it('without the group\'s name it still names the contact', () => {
  expect(shown()).toBe('⏳ Einladung an Bea gesendet')
})

// ── on #571's reading of merged contacts (#587): shown as the entry, read and quoted by the original conversation ──


it('two ids that became one person: the invitation once, both unread messages kept, a quote only from its own conversation', () => {
  const msg = (id: string, rel: string, at: number, over: Partial<MessageLine> = {}): MessageLine => ({ kind: 'message', id: `msg:in:${id}`, key: `c:${rel}`, at, dir: 'in', contactId: rel, text: id,
    mid: `mid-${id}`, replyTo: null, sentAt: at, receivedAt: at, digest: null, draftKey: null, held: null, status: null, ...over })
  const read = msg('read', 'bea-2', T - 3000)
  const first = msg('first', 'bea', T - 2000, { replyTo: 'mid-read' })
  const second = msg('second', 'bea-2', T - 1000)
  const invite: LogLine = { ...line, key: 'c:bea-2', subject: 'bea-2' }
  const model = project(input({
    contacts: [{ ...(contact as object), aliases: ['bea-2'] } as never],
    lines: [read, first, second, invite],
    groups: [{ id: 'g1', name: 'Garten', phase: 'member', members: [], pending: [], listed: true, vouchThreshold: '1' }] as never,
    // before the join only the alias's conversation was read, up to its first message
    reads: { 'c:bea-2': orderKey(read) },
  }))
  const items = model.conversations.get('c:bea')!.items
  expect(items.filter((i) => i.kind === 'system' && i.system === 'invitedInto')).toMatchObject([{ subject: 'bea', values: { group: 'Garten' } }])
  expect(model.contacts[0]!.conversation.unread).toBe(2)
  // `first` came in the other original conversation: the alias's message it names is not its quote
  expect((items.find((i) => i.id === first.id) as MessageItem).replyTo).toBeUndefined()
  expect(previewText(model.contacts[0]!.conversation.preview, { t: de, f } as never, { group: false })).toBe('⏳ Du hast Bea in „Garten“ eingeladen')
})

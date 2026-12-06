// The inviter's line is the newest in the conversation: the contact list's preview says it with the
// names, as the conversation does, and not with its placeholders (#585).
import { expect, it } from 'vitest'
import { project, type ProjectionInput } from '../../src/adapters/rltp/projection'
import { EMPTY_ENCOUNTERS, type LogLine } from '../../src/adapters/rltp/app-data'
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

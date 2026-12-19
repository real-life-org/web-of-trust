// A message a block kept unsent (held as blocked) stays unsent after the unblock. While the contact is
// blocked it says so and offers nothing; once the contact can be written to again it says "Not sent" and
// offers what a failed message offers: send it again as a new message (a new draft key).
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createNavStore } from '../src/app/nav'
import { AppContextProvider } from '../src/hooks'
import { LanguageProvider } from '../src/i18n'
import { composeScenario } from '../harness/boot'
import { iiw } from '../harness/scenarios'
import { ConversationScreen } from '../src/screens/chat/ConversationScreen'
import type { AppPort, Availability, Conversation, ConversationKey, Loadable, MessageId, MessageItem, ReadStore, Revision } from '../src/port'

const KEY = 'c:marcus' as ConversationKey
const held: MessageItem = {
  kind: 'message',
  id: 'msg:out:held-1' as MessageId,
  author: { kind: 'self' },
  text: 'held for you',
  at: Date.parse('2026-10-15T13:30:00Z'),
  origin: 'this-device',
  delivery: { phase: 'held', reason: 'blocked' },
  signed: false,
  selectableForReport: false,
}

function conversation(lang: 'en' | 'de', composer: Availability, send: AppPort['trust']['send']) {
  const comp = composeScenario(iiw)
  const value: Conversation = { key: KEY, title: 'Marcus Webb', items: [held], hasEarlier: false, composer }
  const ready: Loadable<Conversation> = { status: 'ready', value, asOf: '1:1:1' as Revision }
  const store: ReadStore<Loadable<Conversation>> = { get: () => ready, subscribe: () => () => undefined }
  const port: AppPort = {
    ...comp.port,
    stores: { ...comp.port.stores, conversation: (k) => (k === KEY ? store : comp.port.stores.conversation(k)) },
    trust: { ...comp.port.trust, send },
  }
  return render(
    <LanguageProvider lang={lang}>
      <AppContextProvider value={{ port, platform: comp.platform, nav: createNavStore() }}>
        <ConversationScreen conversationKey={KEY} />
      </AppContextProvider>
    </LanguageProvider>,
  )
}

const send = () => vi.fn<AppPort['trust']['send']>(() => ({ actId: 'x' as never, journaled: Promise.resolve(true), done: Promise.resolve({ ok: true, value: { messageId: 'm' as MessageId } }) }) as never)

describe('a message a block kept unsent', () => {
  it('while the contact is blocked: "Not sent · contact blocked", no action', async () => {
    conversation('en', { ok: false, reason: 'blocked' }, send())
    expect(await screen.findByText(/ · Not sent · contact blocked$/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send again as a new message' })).toBeNull()
  })

  it('after the unblock: "Not sent", sent again only as a new message with a new draft key', async () => {
    const s = send()
    conversation('en', { ok: true }, s)
    const again = await screen.findByRole('button', { name: 'Send again as a new message' })
    expect(screen.queryByText(/contact blocked/)).toBeNull()
    expect(screen.getByText(/· Not sent$/)).toBeInTheDocument()
    fireEvent.click(again)
    expect(s).toHaveBeenCalledTimes(1)
    const [key, text, draftKey] = s.mock.calls[0]!
    expect([key, text]).toEqual([KEY, 'held for you'])
    expect(draftKey).not.toBe('held-1')
  })

  it('German: "Nicht gesendet", "Als neue Nachricht senden"', async () => {
    conversation('de', { ok: true }, send())
    expect(await screen.findByRole('button', { name: 'Als neue Nachricht senden' })).toBeInTheDocument()
    expect(screen.getByText(/· Nicht gesendet$/)).toBeInTheDocument()
  })
})

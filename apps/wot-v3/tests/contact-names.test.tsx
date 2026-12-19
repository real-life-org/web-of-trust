// The own name for a contact on screen: the contact detail offers "change name" and says what the person calls
// themselves where the own name differs from their signed profile; the sheet saves only a name the rule keeps;
// the success of a connection with another app that sent no name asks for one before it closes.
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { createNavStore } from '../src/app/nav'
import { AppContextProvider } from '../src/hooks'
import { LanguageProvider } from '../src/i18n'
import { ToastProvider } from '../src/ui/primitives'
import { composeScenario } from '../harness/boot'
import { iiw } from '../harness/scenarios'
import { ContactDetailView } from '../src/screens/contacts/ContactDetailScreen'
import { RenameSheet } from '../src/screens/contacts/RenameSheet'
import { successOffer } from '../src/screens/verify/success-offer'
import { VerifyView } from '../src/screens/verify/VerifyScreen'
import { backDispatcher, useBackInFlow } from '../src/hooks'
import type { VerifyState } from '../src/flows/verify'
import type { ContactDetail, ContactId } from '../src/port'

const OK = { ok: true } as const
const NO = { ok: false, reason: 'not-supported' } as const
const detail = (over: Partial<ContactDetail> = {}): ContactDetail =>
  ({
    id: 'c-bea' as ContactId, name: 'Mama', image: null, verification: 'mutual', trust: { given: false, received: false, paused: false, pending: false },
    blocked: false, channel: true, aliases: [], classes: { anchorMapping: { setting: 'default', on: false }, profile: { setting: 'default', on: false }, star: { setting: 'default', on: true }, groupStar: { setting: 'default', on: true }, sealedGroupStar: { setting: 'default', on: false } },
    introducedBy: null, metAt: null, lastMetAt: null, sharedGroups: null, sharedContacts: null, ownName: 'Mama', profileName: 'Maria',
    actions: { counterVerify: NO, verifyAgain: OK, giveTrust: OK, withdrawTrust: NO, pause: OK, invite: NO, introduce: NO, report: OK, block: OK, unblock: NO, remove: NO, rename: OK },
    ...over,
  }) as ContactDetail

function mount(node: React.ReactNode, lang: 'en' | 'de' = 'en') {
  const comp = composeScenario(iiw)
  render(
    <LanguageProvider lang={lang}>
      <AppContextProvider value={{ port: comp.port, platform: comp.platform, nav: createNavStore() }}>
        <ToastProvider>{node}</ToastProvider>
      </AppContextProvider>
    </LanguageProvider>,
  )
}

/** VerifyView with the flow's system-back handler, as VerifyScreen registers it around the view */
function AsVerifyScreen({ state, send }: { state: VerifyState; send: (e: { type: string }) => void }) {
  useBackInFlow(() => send({ type: 'back' }))
  return <VerifyView state={state} send={send as never} />
}

describe('the own name on screen', () => {
  it('the detail says what the person calls themselves when the own name differs, and offers to change it', async () => {
    mount(<ContactDetailView contact={detail()} onBack={() => undefined} />)
    expect(await screen.findByText('calls themselves Maria')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change name' })).toBeInTheDocument()
  })

  it('no such line when the own name is the profile name, or there is no own name', async () => {
    mount(<ContactDetailView contact={detail({ ownName: null, name: 'Maria' })} onBack={() => undefined} />, 'de')
    await screen.findByRole('button', { name: 'Name ändern' })
    expect(screen.queryByText(/nennt sich/)).toBeNull()
  })

  it('the sheet saves only a name the rule keeps, and offers to remove an own name', async () => {
    mount(<RenameSheet contactId={'c-bea' as ContactId} ownName="Mama" shownName="Mama" open onClose={() => undefined} fallbackFocus={{ current: null }} />)
    const field = await screen.findByLabelText('Name')
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled() // the same name again
    fireEvent.change(field, { target: { value: 'x'.repeat(65) } })
    expect(save).toBeDisabled()
    expect(screen.getByText(/This name cannot be used/)).toBeInTheDocument()
    fireEvent.change(field, { target: { value: 'Mutti' } })
    expect(save).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Remove your name' })).toBeInTheDocument()
  })

  it('the success of a connection asks for a name only for another app\'s party without one', () => {
    const ready = (v: ContactDetail) => ({ status: 'ready', value: v, asOf: '1' as never }) as const
    expect(successOffer(ready(detail({ channel: false, name: null, ownName: null, profileName: null })))).toBe('name')
    expect(successOffer(ready(detail({ channel: false, name: 'Kim', ownName: 'Kim', profileName: null })))).toBe('close')
    // a contact of this app without a name yet: its profile follows over the connection, no question
    expect(successOffer(ready(detail({ channel: true, name: null, ownName: null, profileName: null })))).toBe('trust')
  })

  it('the success of a connection with another app that sent no name: no close, and the system back stays on the field', async () => {
    const comp = composeScenario(iiw)
    const foreign = detail({ id: 'connect:e-7' as ContactId, channel: false, name: null, ownName: null, profileName: null })
    const ready = { status: 'ready', value: foreign, asOf: '1' } as never
    const store = { get: () => ready, subscribe: () => () => undefined }
    const port = { ...comp.port, stores: { ...comp.port.stores, contact: () => store } } as never
    const sent: string[] = []
    const state = { name: 'success', run: 1, mutual: [], contactId: 'connect:e-7', name2: null, isNew: true, recognized: false } as unknown as VerifyState
    render(
      <LanguageProvider lang="en">
        <AppContextProvider value={{ port, platform: comp.platform, nav: createNavStore() }}>
          <ToastProvider><AsVerifyScreen state={state} send={(e) => void sent.push(e.type)} /></ToastProvider>
        </AppContextProvider>
      </LanguageProvider>,
    )
    expect(await screen.findByLabelText("What is this person's name?")).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /close/i })).toBeNull()
    act(() => void backDispatcher(comp.platform.lifecycle).dispatch())
    expect(sent).toEqual([])
    expect(screen.getByLabelText("What is this person's name?")).toBeInTheDocument()
  })
})

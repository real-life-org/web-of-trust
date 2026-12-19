// A code or a proposal without a name (Keyring sends none, in either direction): the confirm screens say that the
// other app sends no name, instead of calling an absent name self-stated. With a name, the note stays.
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { createNavStore } from '../src/app/nav'
import { AppContextProvider } from '../src/hooks'
import { LanguageProvider } from '../src/i18n'
import { ToastProvider } from '../src/ui/primitives'
import { composeScenario } from '../harness/boot'
import { iiw } from '../harness/scenarios'
import { VerifyView } from '../src/screens/verify/VerifyScreen'
import type { VerifyState } from '../src/flows/verify'
import type { ConnectionId, DecisionId } from '../src/port'

const scanner = (name: string | null) =>
  ({ name: 'confirm', run: 1, mutual: [], raw: 'x', origin: 'camera', preview: { role: 'displayed', name, knownContact: null, self: false } }) as unknown as VerifyState
const inviter = (name2: string | null) =>
  ({ name: 'connectIncoming', run: 1, mutual: [], card: null, connection: 'e1' as ConnectionId, decision: 'sharedconnect:e1' as DecisionId, name2, busy: null, failed: false }) as unknown as VerifyState

function mount(state: VerifyState, lang: 'en' | 'de' = 'en') {
  const comp = composeScenario(iiw)
  render(
    <LanguageProvider lang={lang}>
      <AppContextProvider value={{ port: comp.port, platform: comp.platform, nav: createNavStore() }}>
        <ToastProvider><VerifyView state={state} send={() => undefined} /></ToastProvider>
      </AppContextProvider>
    </LanguageProvider>,
  )
}

describe('confirming without a name', () => {
  it('the scanner of a code without a name: the other app sends no name', async () => {
    mount(scanner(null))
    expect(await screen.findByText('The other app sends no name.')).toBeInTheDocument()
    expect(screen.queryByText('The name is self-stated.')).toBeNull()
  })

  it('the inviter asked by a proposal without a name: the other app sends no name', async () => {
    mount(inviter(null), 'de')
    expect(await screen.findByText('Die andere App schickt keinen Namen.')).toBeInTheDocument()
    expect(screen.queryByText('Der Name ist selbst angegeben.')).toBeNull()
  })

  it('with a name, on both sides: the name is self-stated', async () => {
    mount(scanner('Noah Lindqvist'))
    expect(await screen.findByText('The name is self-stated.')).toBeInTheDocument()
  })

  it('with a name at the inviter', async () => {
    mount(inviter('Noah Lindqvist'))
    expect(await screen.findByText('The name is self-stated.')).toBeInTheDocument()
    expect(screen.queryByText('The other app sends no name.')).toBeNull()
  })
})

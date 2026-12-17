// The scanner's wait for another app (phase `foreign`, no back-code): the hint follows this phone's reach.
// Online: the other app may answer only while it is open. Offline: the request goes out once this phone is
// online again (no delivery is claimed either way).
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
import type { ConnectionId } from '../src/port'

const foreign = (inReach: boolean | undefined) =>
  ({ name: 'connecting', run: 1, mutual: [], connection: 'e1' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: false, phase: 'foreign', ...(inReach === undefined ? {} : { inReach }) }) as unknown as VerifyState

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

describe('waiting for another app', () => {
  it('online (or reach not known yet): keep the other app open', async () => {
    mount(foreign(true))
    expect(await screen.findByText(/Noah's app has not answered yet\. It may answer only while it is open/)).toBeInTheDocument()
    expect(screen.queryByText(/This phone is offline/)).toBeNull()
  })

  it('offline: the request goes out once this phone is online again', async () => {
    mount(foreign(false))
    expect(await screen.findByText(/This phone is offline\. Your request goes out once it is online again/)).toBeInTheDocument()
  })

  it('offline, in German', async () => {
    mount(foreign(false), 'de')
    expect(await screen.findByText(/Dieses Telefon ist offline\. Deine Anfrage geht raus, sobald es wieder online ist/)).toBeInTheDocument()
  })
})

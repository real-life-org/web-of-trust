// The scanner's wait for another app (phase `foreign`, no back-code): the hint follows this phone's reach.
// Online: the other app may answer only while it is open. Offline: the request goes out once this phone is
// online again. The service unreachable: it is named. No service set up: no wait, an error with its way back.
// No text claims a delivery.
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

const foreign = (reach: 'ok' | 'offline' | 'unreachable' | undefined) =>
  ({ name: 'connecting', run: 1, mutual: [], connection: 'e1' as ConnectionId, name2: 'Noah Lindqvist', role: 'scanner', waitLong: false, phase: 'foreign', ...(reach === undefined ? {} : { reach }) }) as unknown as VerifyState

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
    mount(foreign('ok'))
    expect(await screen.findByText(/Noah's app has not answered yet\. It may answer only while it is open/)).toBeInTheDocument()
    expect(screen.queryByText(/This phone is offline/)).toBeNull()
  })

  it('offline: the request goes out once this phone is online again', async () => {
    mount(foreign('offline'))
    expect(await screen.findByText(/This phone is offline\. Your request goes out once it is online again/)).toBeInTheDocument()
  })

  it('online, but the connection service cannot be reached: the service is named, not the network', async () => {
    mount(foreign('unreachable'))
    expect(await screen.findByText(/The connection service cannot be reached right now/)).toBeInTheDocument()
    expect(screen.queryByText(/This phone is offline/)).toBeNull()
  })

  it('no connection service set up: the error says why and offers the way back', async () => {
    mount({ name: 'scanError', run: 1, mutual: [], code: 'foreign-no-carrier' } as unknown as VerifyState)
    expect(await screen.findByText(/none is set up on this device/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('offline, in German', async () => {
    mount(foreign('offline'), 'de')
    expect(await screen.findByText(/Dieses Telefon ist offline\. Deine Anfrage geht raus, sobald es wieder online ist/)).toBeInTheDocument()
  })
})

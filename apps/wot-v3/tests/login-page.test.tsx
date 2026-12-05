// The login page with its hook (hooks/login.ts) on a port whose login is scripted: one opening per
// start of the page, also under React's StrictMode; a page that goes while the request is shown
// releases it; and the list of services in the profile tab shows what the port holds.
import { StrictMode } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { createNavStore } from '../src/app/nav'
import { AppContextProvider } from '../src/hooks'
import { LanguageProvider } from '../src/i18n'
import { composeScenario } from '../harness/boot'
import { iiw } from '../harness/scenarios'
import { LoginScreen } from '../src/screens/login/LoginScreen'
import { IdentitySettingsScreen } from '../src/screens/identity/IdentitySettingsScreen'
import type { AppPort, LoginOpened, LoginServiceView, Result } from '../src/port'

const RAW = 'https://web-of-trust.de/a#client_id=x&request_uri=y'
afterEach(cleanup)

function world(o: { opened?: Promise<LoginOpened>; logins?: Result<readonly LoginServiceView[]> } = {}) {
  const comp = composeScenario(iiw)
  const calls: string[] = []
  let n = 0
  const port: AppPort = {
    ...comp.port,
    trust: {
      ...comp.port.trust,
      openLogin: async (raw) => {
        calls.push(`open ${raw === RAW ? 'raw' : raw}`)
        return o.opened ?? { kind: 'request', request: { id: `id-${++n}`, host: 'dienst.example', expiresAt: 1, profile: { name: 'Anton' } } }
      },
      releaseLogin: (id) => {
        calls.push(`release ${id}`)
      },
      logins: async () => o.logins ?? { ok: true, value: [] },
    },
  }
  const wrap = (node: React.ReactNode) => (
    <LanguageProvider lang="de">
      <AppContextProvider value={{ port, platform: comp.platform, nav: createNavStore() }}>{node}</AppContextProvider>
    </LanguageProvider>
  )
  return { calls, wrap }
}

describe('the login page', () => {
  it('opens the link once, also when React mounts the page twice', async () => {
    const w = world()
    render(w.wrap(<StrictMode><LoginScreen raw={RAW} onExit={() => undefined} /></StrictMode>))
    await screen.findByText('dienst.example möchte dich anmelden.')
    expect(w.calls).toEqual(['open raw'])
  })

  it('a page that goes while the request is shown releases it', async () => {
    const w = world()
    const page = render(w.wrap(<LoginScreen raw={RAW} onExit={() => undefined} />))
    await screen.findByText('dienst.example möchte dich anmelden.')
    page.unmount()
    expect(w.calls).toEqual(['open raw', 'release id-1'])
  })

  it('a page that goes while the link is opened releases the request once it is there', async () => {
    let open: (o: LoginOpened) => void = () => undefined
    const w = world({ opened: new Promise((r) => (open = r)) })
    const page = render(w.wrap(<LoginScreen raw={RAW} onExit={() => undefined} />))
    await waitFor(() => expect(w.calls).toEqual(['open raw']))
    page.unmount()
    await act(async () => {
      open({ kind: 'request', request: { id: 'late', host: 'dienst.example', expiresAt: 1, profile: {} } })
      await Promise.resolve()
    })
    await waitFor(() => expect(w.calls).toEqual(['open raw', 'release late']))
  })
})

describe('the services in the profile tab', () => {
  const tab = <IdentitySettingsScreen onChangeProtection={() => undefined} onDelete={() => undefined} onLock={() => undefined} />

  it('lists the hosts the device holds an identifier for, and says which is deactivated', async () => {
    const w = world({ logins: { ok: true, value: [{ host: 'dienst.example', deactivated: false }, { host: 'weg.example', deactivated: true }] } })
    render(w.wrap(tab))
    await screen.findByText('Dienste mit einer Kennung auf diesem Gerät')
    expect(screen.getByText('dienst.example')).toBeTruthy()
    expect(screen.getByText('weg.example').parentElement?.textContent).toContain('deaktiviert')
    expect(screen.getByText('dienst.example').parentElement?.textContent).not.toContain('deaktiviert')
  })

  it('no service, or a list that cannot be read: no section', async () => {
    for (const logins of [{ ok: true, value: [] }, { ok: false, error: { kind: 'locked' } }] as Result<readonly LoginServiceView[]>[]) {
      const w = world({ logins })
      render(w.wrap(tab))
      await act(async () => {
        await Promise.resolve()
      })
      expect(screen.queryByText('Dienste mit einer Kennung auf diesem Gerät')).toBeNull()
      cleanup()
    }
  })
})

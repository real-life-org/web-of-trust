// The login page (screens/login/LoginScreen.tsx): what it shows comes from the request as it was opened
// and from the decision the state carries; what it says after a decision is what the state knows. A
// refused opening names no host; only a confirmation the service accepted reads as accepted.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNavStore } from '../src/app/nav'
import { AppContextProvider } from '../src/hooks'
import { LanguageProvider } from '../src/i18n'
import { de } from '../src/i18n/de'
import { en } from '../src/i18n/en'
import { composeScenario } from '../harness/boot'
import { iiw } from '../harness/scenarios'
import { LoginView } from '../src/screens/login/LoginScreen'
import { LOGIN_STATES, type LoginState } from '../src/flows/login'
import type { LoginRequestView } from '../src/port'

const RAW = 'https://web-of-trust.de/a#client_id=x&request_uri=y'
const PIC = 'data:image/png;base64,iVBORw0KGgo='
const request = (profile: LoginRequestView['profile'] = { name: 'Anton', picture: PIC }): LoginRequestView => ({ id: 'id-1', host: 'dienst.example', expiresAt: 1, profile })
const BOTH = { name: true, picture: true }
const decided = { run: 1, request: request(), choice: 'confirm', give: BOTH } as const

/** Radix draws the image once `Image` reports a load, which jsdom never does (see contact-list-image) */
class LoadingImage {
  complete = false
  naturalWidth = 0
  crossOrigin: string | null = null
  referrerPolicy = ''
  addEventListener() {}
  removeEventListener() {}
  set src(_v: string) {
    this.complete = true
    this.naturalWidth = 1
  }
}
beforeEach(() => vi.stubGlobal('Image', LoadingImage))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const picture = () => document.querySelector(`img[src="${PIC}"]`)

function view(state: LoginState, send = vi.fn(), lang: 'de' | 'en' = 'de') {
  const comp = composeScenario(iiw)
  render(
    <LanguageProvider lang={lang}>
      <AppContextProvider value={{ port: comp.port, platform: comp.platform, nav: createNavStore() }}>
        <LoginView state={state} send={send} />
      </AppContextProvider>
    </LanguageProvider>,
  )
  return send
}
const text = () => document.body.textContent ?? ''

describe('the request', () => {
  it('shows the verified host, the trial note, and the profile of the request, not the app’s own', () => {
    // the scenario's own profile is another one: nothing of it appears
    view({ name: 'review', run: 0, raw: RAW, request: request(), changed: false })
    expect(text()).toContain('dienst.example möchte dich anmelden.')
    expect(text()).toContain('Die App hat geprüft, dass die Anfrage von dienst.example kommt.')
    expect(text()).toContain('Versuch. Mit deinen Wiederherstellungswörtern allein bekommst du diese Anmeldekennung nicht zurück.')
    expect(text()).toContain('Das teilst du mit dienst.example:')
    expect(screen.getByText('Anton')).toBeTruthy()
    expect(picture()).not.toBeNull()
    expect(text()).not.toContain(de.login.changed)
  })

  it('the switch decides what is shown and what is sent: on gives both, off gives nothing, each stated', () => {
    const send = view({ name: 'review', run: 0, raw: RAW, request: request(), changed: false })
    fireEvent.click(screen.getByRole('button', { name: 'Anmelden' }))
    expect(send).toHaveBeenLastCalledWith({ type: 'confirm', give: { name: true, picture: true } })
    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.queryByText('Anton')).toBeNull()
    expect(picture()).toBeNull()
    expect(text()).toContain('Nur eine Kennung, die nur dort gilt')
    fireEvent.click(screen.getByRole('button', { name: 'Anmelden' }))
    expect(send).toHaveBeenLastCalledWith({ type: 'confirm', give: { name: false, picture: false } })
  })

  it('decline and back are two things: one decides, the other leaves the request open', () => {
    const send = view({ name: 'review', run: 0, raw: RAW, request: request(), changed: false })
    fireEvent.click(screen.getByRole('button', { name: 'Ablehnen' }))
    expect(send).toHaveBeenLastCalledWith({ type: 'decline' })
    fireEvent.click(screen.getByRole('button', { name: 'Zurück' }))
    expect(send).toHaveBeenLastCalledWith({ type: 'back' })
  })

  it('a profile without name and picture: only an identifier, and no switch', () => {
    view({ name: 'review', run: 0, raw: RAW, request: request({}), changed: false })
    expect(text()).toContain('Nur eine Kennung, die nur dort gilt')
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('opened again after the profile changed: the page says so', () => {
    view({ name: 'review', run: 2, raw: RAW, request: request({ name: 'Anton T.' }), changed: true })
    expect(text()).toContain('Dein Profil hat sich geändert. Prüfe bitte noch einmal, was du teilen möchtest.')
    expect(screen.getByText('Anton T.')).toBeTruthy()
  })

  it('while the answer is under way the page shows what was decided, and no button decides again', () => {
    const send = view({ name: 'sending', run: 1, raw: RAW, request: request(), choice: 'confirm', give: { name: true, picture: false } })
    expect(screen.getByText('Anton')).toBeTruthy()
    expect(picture()).toBeNull()
    for (const name of ['Anmelden', 'Ablehnen']) {
      const b = screen.getByRole('button', { name }) as HTMLButtonElement
      expect(b.disabled).toBe(true)
      fireEvent.click(b)
    }
    expect(send).not.toHaveBeenCalled()
  })
})

describe('a refusal under way', () => {
  it('shares nothing and shows no preview of a share: the page says what was decided', () => {
    const send = view({ name: 'sending', run: 1, raw: RAW, request: request(), choice: 'decline', give: { name: false, picture: false } })
    expect(text()).toContain('Du lehnst die Anmeldung bei dienst.example ab.')
    expect(text()).not.toContain('Das teilst du mit')
    expect(text()).not.toContain('Kennung')
    expect(screen.queryByText('Anton')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Anmelden' })).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('what the page says afterwards', () => {
  const cases: [string, LoginState, string[], string[]][] = [
    ['accepted, another device', { ...decided, name: 'accepted', returned: 'none' }, ['dienst.example hat deine Anmeldung angenommen.', 'Kehre zu dienst.example zurück, um dort fortzufahren.'], ['Zurück zu dienst.example', 'anderen Gerät']],
    ['accepted, browser open', { ...decided, name: 'accepted', returned: 'opened', url: 'https://dienst.example/r' }, ['dienst.example hat deine Anmeldung angenommen.', 'Fahre im Browser bei dienst.example fort.', 'Zurück zu dienst.example'], []],
    ['accepted, browser blocked', { ...decided, name: 'accepted', returned: 'failed', url: 'https://dienst.example/r' }, ['Der Browser hat sich nicht geöffnet'], []],
    ['declined', { ...decided, choice: 'decline', name: 'declined' }, ['Du hast die Anmeldung bei dienst.example abgelehnt.'], ['angenommen']],
    ['400', { ...decided, name: 'answered', status: 400 }, ['dienst.example hat die Anmeldung nicht angenommen.', 'Starte die Anmeldung bei dienst.example neu.'], []],
    ['400 stale', { ...decided, name: 'answered', status: 400, verdict: 'stale' }, ['dienst.example kennt einen neueren Stand deiner Kennung.'], ['Starte']],
    ['400 contested', { ...decided, name: 'answered', status: 400, verdict: 'contested' }, ['dienst.example meldet widersprüchliche Stände deiner Kennung. Wende dich an dienst.example.'], ['gesperrt']],
    ['400 invalid', { ...decided, name: 'answered', status: 400, verdict: 'invalid' }, ['dienst.example erkennt deine Kennung nicht als gültig an.'], ['Starte']],
    ['400 unsupported', { ...decided, name: 'answered', status: 400, verdict: 'unsupported' }, ['dienst.example unterstützt die Kennung dieser App nicht.'], ['Starte']],
    ['another status', { ...decided, name: 'answered', status: 500 }, ['dienst.example hat geantwortet, die Anmeldung aber nicht bestätigt.'], ['hat deine Anmeldung angenommen']],
    ['decline, 400', { ...decided, choice: 'decline', name: 'answered', status: 400 }, ['dienst.example hat deine Ablehnung nicht angenommen.'], ['Anmeldung nicht angenommen']],
    ['decline, another status', { ...decided, choice: 'decline', name: 'answered', status: 500 }, ['dienst.example hat geantwortet, die Ablehnung aber nicht bestätigt.'], []],
    ['unconfirmed', { ...decided, name: 'unconfirmed' }, ['Die App hat versucht, deine Anmeldung zu senden. Eine Bestätigung fehlt. Sieh bei dienst.example nach, ob du angemeldet bist.'], ['angenommen', 'fehlgeschlagen']],
    ['unconfirmed decline', { ...decided, choice: 'decline', name: 'unconfirmed' }, ['Du hast abgelehnt. Ob dienst.example davon erfahren hat, ist unklar.'], []],
    ['unsent window', { ...decided, name: 'decided-unsent', why: 'window' }, ['Deine Entscheidung ist gespeichert. Gesendet wurde sie nicht, weil die Anfrage zu diesem Zeitpunkt nicht mehr gültig war.', 'starte die Anmeldung bei dienst.example neu'], []],
    ['unsent clock', { ...decided, name: 'decided-unsent', why: 'clock' }, ['weil die App die Uhrzeit nicht lesen konnte'], []],
    ['unsent closed, declined', { ...decided, choice: 'decline', name: 'decided-unsent', why: 'closed' }, ['weil die App vorher gesperrt wurde'], ['starte die Anmeldung']],
    ['unsent nothing', { ...decided, name: 'decided-unsent', why: 'nothing-to-send' }, ['Deine Entscheidung ist gespeichert. Gesendet wurde nichts.'], []],
    ['decided before', { ...decided, name: 'decided-before' }, ['Über diese Anfrage hast du bereits entschieden. Ob dienst.example davon erfahren hat, weiß die App nicht. Sieh bei dienst.example nach.'], ['Link erneut öffnen']],
    ['undecided window', { ...decided, raw: RAW, name: 'undecided', code: 'outside-window' }, ['Nicht entschieden', 'Die Anfrage war zu diesem Zeitpunkt nicht gültig.', 'Bei diesem Versuch wurde nichts gespeichert und nichts gesendet.'], ['Link erneut öffnen']],
    // another page of the same request decided it: that stands, and the page does not say that nothing was sent
    ['undecided, decided elsewhere', { ...decided, raw: RAW, name: 'undecided', code: 'request-decided' }, ['Schon entschieden', 'Über diese Anfrage wurde in der App bereits entschieden. Dieser Versuch hat daran nichts geändert und nichts gesendet. Sieh bei dienst.example nach.'], ['Nicht entschieden', 'wurde nichts gespeichert', 'Link erneut öffnen']],
    ['undecided unknown request', { ...decided, raw: RAW, name: 'undecided', code: 'unknown-request' }, ['Die App hält diese Anfrage nicht mehr offen.', 'Bei diesem Versuch wurde nichts gespeichert und nichts gesendet.', 'Link erneut öffnen'], []],
    ['undecided keys', { ...decided, raw: RAW, name: 'undecided', code: 'keys-missing' }, ['Diese App kann keine Anmeldekennung anlegen.'], ['Link erneut öffnen']],
    ['unknown commit', { ...decided, raw: RAW, name: 'unknown-commit' }, ['Die App weiß nicht, ob deine Entscheidung hier gespeichert wurde. Bei diesem Versuch hat sie nichts gesendet. Öffne den Link erneut.', 'Link erneut öffnen'], ['angenommen']],
    ['local error', { ...decided, raw: RAW, name: 'local-error' }, ['Die App konnte die Anfrage nicht bearbeiten.', 'Link erneut öffnen'], ['gespeichert', 'gesendet', 'angenommen']],
  ]
  it.each(cases)('%s', (_, state, has, hasNot) => {
    view(state)
    for (const t of has) expect(text()).toContain(t)
    for (const t of hasNot) expect(text()).not.toContain(t)
  })

  it('only a confirmation the service accepted reads as accepted, in both languages', () => {
    for (const lang of ['de', 'en'] as const) {
      const word = lang === 'de' ? 'hat deine Anmeldung angenommen' : 'accepted your login'
      for (const [label, state] of cases) {
        view(state, vi.fn(), lang)
        expect(text().includes(word), `${lang}: ${label}`).toBe(state.name === 'accepted')
        cleanup()
      }
    }
  })

  it('a refused opening names no host: nothing of the link was verified', () => {
    for (const lang of ['de', 'en'] as const) {
      const l = lang === 'de' ? de.login : en.login
      for (const [key, value] of Object.entries(l)) {
        if (key.startsWith('unopened')) expect(value, key).not.toContain('{host}')
      }
    }
    view({ name: 'unopened', run: 0, raw: 'https://web-of-trust.de/a#client_id=decentralized_identifier%3Adid%3Awebvh%3AQm%3Aangreifer.example&request_uri=y', reason: 'service-invalid' })
    expect(text()).toContain('Die App konnte den Nachweis des Dienstes nicht bestätigen.')
    expect(text()).not.toContain('angreifer.example')
    expect(screen.queryByRole('button', { name: 'Link erneut öffnen' })).toBeNull()
  })

  it('the ways on: the link again where that can change something, the way back where the service gave one, and done', () => {
    const send = view({ name: 'unopened', run: 0, raw: RAW, reason: 'log-unavailable' })
    fireEvent.click(screen.getByRole('button', { name: 'Link erneut öffnen' }))
    expect(send).toHaveBeenLastCalledWith({ type: 'retry' })
    fireEvent.click(screen.getByRole('button', { name: 'Fertig' }))
    expect(send).toHaveBeenLastCalledWith({ type: 'done' })
    cleanup()
    const again = view({ ...decided, name: 'accepted', returned: 'failed', url: 'https://dienst.example/r' })
    fireEvent.click(screen.getByRole('button', { name: 'Zurück zu dienst.example' }))
    expect(again).toHaveBeenLastCalledWith({ type: 'return' })
  })

  it('every state has a view, and every reason and code has its sentence in both languages', () => {
    const shown = new Set<string>(['opening', 'unopened', 'review', 'sending', 'returning', 'exit', ...cases.map(([, s]) => s.name)])
    expect([...LOGIN_STATES].filter((s) => !shown.has(s))).toEqual([])
    expect(Object.keys(en.login).sort()).toEqual(Object.keys(de.login).sort())
    view({ name: 'opening', run: 0, raw: RAW, changed: false })
    expect(text()).toContain('Wird geprüft…')
    cleanup()
    view({ ...decided, name: 'returning', url: 'https://dienst.example/r' })
    expect(text()).toContain('Browser wird geöffnet…')
  })
})

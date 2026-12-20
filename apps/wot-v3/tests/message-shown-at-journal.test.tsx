// The real conversation screen over the real adapter (loopback): after the tap on Send the text stands in
// the thread, and the composer is empty, before the act's holder call returned and before any holder read
// of a sync (session.ts `showJournaled`).
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createNavStore } from '../src/app/nav'
import { AppContextProvider } from '../src/hooks'
import { LanguageProvider } from '../src/i18n'
import { ConversationScreen } from '../src/screens/chat/ConversationScreen'
import type { ConversationKey, Loadable, ReadStore } from '../src/port'
import { virtualClock } from '../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, memoryCarrier } from '../harness/loopback'
import { gate, heldViews } from './rltp/hold-holder-views'

vi.mock('@real-life/trust-protocol', async (orig) => (await import('./rltp/hold-holder-views')).withHeldViews(await orig()))

const T0 = Date.parse('2026-10-15T13:30:00-07:00')

const value = <T,>(s: ReadStore<Loadable<T>>): T => {
  const v = s.get()
  if (v.status !== 'ready') throw new Error(`store ${v.status}`)
  return v.value
}

describe('the conversation screen after Send', () => {
  it('shows the text in the thread before the act and any holder read returned', async () => {
    heldViews.beforeViews = null
    heldViews.afterViews = null
    heldViews.beforeSend = null
    const carrier = memoryCarrier()
    const clock = virtualClock(T0, 'America/Los_Angeles')
    const a = heldViews.created
    const A = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 13 })
    const B = await loopbackDevice({ carrier, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 19 })
    const settle = async () => {
      for (let i = 0; i < 5; i++) {
        await carrier.settled()
        await A.port.session()?.idle()
        await B.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    const shown = await B.port.trust.showCard().done
    if (!shown.ok) throw new Error('show')
    if (!(await A.port.trust.confirmCard(shown.value.qr).done).ok) throw new Error('scan')
    await settle()
    await B.port.trust.counterVerify(value(B.port.stores.contacts)[0]!.id).done
    await settle()
    const key = `c:${value(A.port.stores.contacts)[0]!.id}` as ConversationKey

    render(
      <LanguageProvider lang="en">
        <AppContextProvider value={{ port: A.port, platform: A.platform, nav: createNavStore() }}>
          <ConversationScreen conversationKey={key} />
        </AppContextProvider>
      </LanguageProvider>,
    )
    const field = await screen.findByPlaceholderText(/^Message /)

    // from the tap on: no holder read returns, the act does not reach the library
    const views = gate()
    const sendCall = gate()
    heldViews.beforeViews = async (who) => {
      if (who === a) await views.pass()
    }
    heldViews.beforeSend = async (who) => {
      if (who === a) await sendCall.pass()
    }
    // a read that began before the gate (the screen's own, as it marks the conversation read) is past it
    // and still returns: it is waited out, then the count is taken. Every read from here on stops at the gate
    const begun = heldViews.viewsBegun.get(a) ?? 0
    await vi.waitFor(() => expect(heldViews.views.get(a) ?? 0).toBe(begun))
    const viewsBefore = heldViews.views.get(a) ?? 0
    const sendsBefore = heldViews.sends.length
    fireEvent.change(field, { target: { value: 'right away' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    const thread = () => within(document.body).queryByText('right away')
    await vi.waitFor(() => expect(thread()).not.toBeNull())
    expect((field as HTMLTextAreaElement | HTMLInputElement).value).toBe('')
    expect(heldViews.views.get(a) ?? 0).toBe(viewsBefore)
    expect(heldViews.sends.length).toBe(sendsBefore)

    await act(async () => {
      heldViews.beforeViews = null
      heldViews.beforeSend = null
      views.release()
      sendCall.release()
      await settle()
      await settle()
    })
    expect(heldViews.sends.slice(sendsBefore)).toEqual([expect.objectContaining({ who: a, ok: true })])
    expect(screen.getByText('right away')).toBeInTheDocument()
  }, 60_000)
})

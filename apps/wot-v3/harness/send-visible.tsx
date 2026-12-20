// The message as a person sends it, for harness.html?measure=gestures (gesture-measure.tsx): the real
// conversation screen in the app's providers, the text typed into its composer, the send button tapped, and
// when the new message shows in the thread. Apart from the page so it is tested on its own
// (tests/harness/send-visible.test.tsx).
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { AppPort, ConversationKey, IntentHandle } from '../src/port'
import { AppContextProvider } from '../src/hooks'
import { LanguageProvider } from '../src/i18n'
import { createNavStore } from '../src/app/nav'
import { ConversationScreen } from '../src/screens/chat/ConversationScreen'
import type { MemoryPerfProbe } from '../src/adapters/rltp'
import type { LoopbackDevice } from './loopback'

export const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

/** whether `root` shows `text` as text (the composer's field holds it as its value, not as text) */
const shows = (root: HTMLElement, text: string): boolean => {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.textContent?.includes(text)) return true
  return false
}

/** The real conversation screen of `d` for `key` in `view`, as the app renders it (ConversationScreen in the
 *  app's providers; the port observed only to keep the handle of the send), the text typed into its composer.
 *  `tap()` taps the send button and returns the send's result; from the tap on a MutationObserver looks for
 *  the text in the thread: its first appearance is marked with the phase of then (`ui.message.shown`) and
 *  waited out two frames (as the code's `visible`, marked `ui.message.visible` with the phase of that
 *  moment); each change of the phase the conversation model gives the message is marked `ui.message.phase`.
 *  After `remove()` nothing more is taken or marked. Mounted, and the text typed, before the measurement settles. */
export async function conversationScreen(d: LoopbackDevice, key: ConversationKey, view: HTMLElement, text: string, probe: MemoryPerfProbe) {
  const handles: IntentHandle<{ messageId: string }>[] = []
  const port: AppPort = {
    ...d.port,
    trust: {
      ...d.port.trust,
      send: (k, t, dk) => {
        const h = d.port.trust.send(k, t, dk)
        handles.push(h)
        return h
      },
    },
  }
  const root = createRoot(view)
  const observer = new MutationObserver(() => look())
  const remove = () => {
    removed = true
    observer.disconnect()
    root.unmount()
    view.replaceChildren()
  }
  const phaseNow = (): string => {
    const c = d.port.stores.conversation(key).get()
    if (c.status !== 'ready') return 'no conversation'
    const m = c.value.items.find((x) => x.kind === 'message' && x.text === text)
    return m?.kind === 'message' ? (m.delivery?.phase ?? 'none') : 'not in the model'
  }
  const seen: { appeared?: number; shownPhase?: string; visible?: number; phase?: string; last?: string } = {}
  /** resolved once `visible` is taken; nothing is taken or marked after the removal */
  let painted: () => void = () => undefined
  const paintedOnce = new Promise<void>((r) => (painted = r))
  let removed = false
  const look = () => {
    if (removed || !shows(view, text)) return
    const phase = phaseNow()
    if (seen.appeared === undefined) {
      seen.appeared = performance.now()
      seen.shownPhase = phase
      probe.mark('ui.message.shown', phase)
      void frame()
        .then(frame)
        .then(() => {
          if (removed) return
          // the phase of this moment, not of the first appearance: it may have moved between the frames
          const now = phaseNow()
          seen.visible = performance.now()
          seen.phase = now
          probe.mark('ui.message.visible', now)
          painted()
        })
    }
    if (phase !== seen.last) {
      seen.last = phase
      probe.mark('ui.message.phase', phase)
    }
  }
  try {
    flushSync(() =>
      root.render(
        <LanguageProvider lang="en">
          <AppContextProvider value={{ port, platform: d.platform, nav: createNavStore() }}>
            <ConversationScreen conversationKey={key} />
          </AppContextProvider>
        </LanguageProvider>,
      ),
    )
    await frame()
    const field = view.querySelector<HTMLInputElement>('input[aria-label^="Message"]')
    if (!field) throw new Error(`send message: the conversation screen has no composer (it shows: ${(view.textContent ?? '').slice(0, 200)})`)
    // typed as a person types: the field's value set natively and an input event, which React reads as a change
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await frame()
    const button = view.querySelector<HTMLButtonElement>('button[aria-label="Send"]')
    if (!button || button.disabled) throw new Error('send message: no send button to tap')
    if (shows(view, text)) throw new Error('send message: the text shows before it was sent')
  } catch (e) {
    remove()
    throw e
  }
  return {
    tap: async () => {
      observer.observe(view, { childList: true, subtree: true, characterData: true })
      view.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click()
      const h = handles[0]
      if (!h || handles.length !== 1) throw new Error(`send message: the tap sent ${handles.length} commands, expected 1`)
      return h.done
    },
    /** what the screen showed: waits for `visible` (the two frames after the first appearance may end
     *  after the device is at rest), at most `withinMs`; without `visible` the message did not show in time */
    seen: async (withinMs = 10_000) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([paintedOnce, new Promise<void>((r) => (timer = setTimeout(r, withinMs)))])
      clearTimeout(timer)
      return {
        ...(seen.visible === undefined ? {} : { visible: seen.visible }),
        ...(seen.phase === undefined ? {} : { phase: seen.phase }),
        ...(seen.shownPhase === undefined ? {} : { shownPhase: seen.shownPhase }),
      }
    },
    remove,
  }
}


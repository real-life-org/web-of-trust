// Login at a service (EXPERIMENTAL, flows/login.ts): the login machine with its effect runner. The
// opening and the decision go through the port, the same-device way back through the platform's
// browser. One opening per start of the page.
//
// The requests a page opened are held by the adapter under their ids. One rule, at one place
// (`createLoginRunner`), says which of them is still wanted: the one the state shows, and the one an
// opening still waits for, and the one a decision under way is about. Every other one is released,
// whenever the state changes, when an opening answers, and when the page ends. Releasing is the
// adapter's to take as nothing where a decision took the request already: the page keeps no second
// account of what the adapter holds. So a result the runner drops (the page moved on between the port's
// answer and its take-over, or before it) leaves nothing behind.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AppPort, LoginServiceView } from '../port'
import type { Platform } from '../platform/ports'
import type { EffectResult } from '../flows/machine'
import { loginMachine, loginNeeds, loginStart, type LoginEffect, type LoginEvent, type LoginState } from '../flows/login'
import { createFlowRunner, type FlowRunner } from './flow-runner'
import { usePlatform, usePort } from './context'

export type { LoginState, LoginEvent, LoginGive, LoginChoice, LoginUnopened } from '../flows/login'
export { loginCanRetry, loginShared } from '../flows/login'

/** `opened(id)`: the port opened a request, which the adapter now holds under that id. */
export function loginExecutor(port: AppPort, platform: Pick<Platform, 'browser'>, opened: (id: string) => void) {
  // The port's calls do not reject. One that does anyway reaches the machine through the runner as a
  // failed effect, which the machine takes as a fault of this device (nothing known about writing or sending).
  return async (e: LoginEffect): Promise<EffectResult> => {
    switch (e.id) {
      case 'login.open': {
        const answer = await port.trust.openLogin(e.raw)
        if (answer.kind === 'request') opened(answer.request.id)
        return { ok: true, value: answer }
      }
      case 'login.confirm':
        // both stated: a value left out would be given
        return { ok: true, value: await port.trust.confirmLogin(e.request, { name: e.give.name, picture: e.give.picture }) }
      case 'login.cancel':
        return { ok: true, value: await port.trust.cancelLogin(e.request) }
      case 'login.browser':
        return { ok: (await platform.browser.open(e.url)) === 'opened' }
    }
  }
}

/** The runner of one login page: the machine, its effects, and the release of every opened request
 *  that is not wanted any more. */
export function createLoginRunner(port: AppPort, platform: Pick<Platform, 'browser' | 'screen'>, raw: string): FlowRunner<LoginState, LoginEvent> {
  /** the requests this page opened and has not let go of */
  const held = new Set<string>()
  let ended = false
  const sweep = () => {
    const s = runner.get()
    for (const id of [...held]) {
      if (!ended && loginNeeds(s, id)) continue
      held.delete(id)
      port.trust.releaseLogin(id)
    }
  }
  const runner = createFlowRunner(
    loginMachine(),
    loginStart(raw),
    loginExecutor(port, platform, (id) => {
      held.add(id)
      sweep()
    }),
    platform,
  )
  runner.subscribe(sweep)
  return {
    ...runner,
    dispose() {
      runner.dispose()
      ended = true
      sweep()
    },
  }
}

export interface LoginFlow {
  readonly state: LoginState
  readonly send: (e: LoginEvent) => void
}

export function useLogin(raw: string, onExit: () => void, override?: LoginState | null): LoginFlow {
  const port = usePort()
  const platform = usePlatform()
  const [first] = useState(() => loginStart(raw).state)
  const [runner, setRunner] = useState<FlowRunner<LoginState, LoginEvent> | null>(null)
  useEffect(() => {
    if (override) return
    // the page goes while a request is shown or opened (another link, the app's navigation): the runner's
    // end releases it, and it stays undecided
    const r = createLoginRunner(port, platform, raw)
    setRunner(r)
    return () => r.dispose()
    // the runner lives as long as the page that started the flow
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const subscribe = runner ? runner.subscribe : noSubscribe
  const get = runner ? runner.get : () => override ?? first
  const state = useSyncExternalStore(subscribe, get, get)
  const exitRef = useRef(onExit)
  useEffect(() => {
    exitRef.current = onExit
  })
  useEffect(() => {
    if (state.name === 'exit') exitRef.current()
  }, [state])
  return { state, send: runner ? runner.send : noop }
}

const noSubscribe = () => () => {}
const noop = () => {}

/** The services this device holds an identifier for, read once when the screen opens; empty until then
 *  and when the read fails. */
export function useLogins(): readonly LoginServiceView[] {
  const port = usePort()
  const [list, setList] = useState<readonly LoginServiceView[]>([])
  useEffect(() => {
    let live = true
    void port.trust
      .logins()
      .then((r) => {
        if (live && r.ok) setList(r.value)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [port])
  return list
}

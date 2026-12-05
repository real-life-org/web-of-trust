// Login at a service (EXPERIMENTAL, flows/login.ts): the login machine with its effect runner. The
// opening and the decision go through the port, the same-device way back through the platform's
// browser. One opening per start of the page; a result that arrives after the page moved on reaches
// no state, and the request it opened is released.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { AppPort, LoginServiceView } from '../port'
import type { Platform } from '../platform/ports'
import type { EffectResult } from '../flows/machine'
import { loginMachine, loginStart, type LoginEffect, type LoginEvent, type LoginState } from '../flows/login'
import { createFlowRunner, type FlowRunner } from './flow-runner'
import { usePlatform, usePort } from './context'

export type { LoginState, LoginEvent, LoginGive, LoginChoice, LoginUnopened } from '../flows/login'
export { loginCanRetry, loginShared } from '../flows/login'

export function loginExecutor(port: AppPort, platform: Pick<Platform, 'browser'>) {
  // The port's calls do not reject. One that does anyway reaches the machine through the runner as a
  // failed effect, which the machine takes as a fault of this device (nothing known about writing or sending).
  return async (e: LoginEffect, signal: AbortSignal): Promise<EffectResult> => {
    switch (e.id) {
      case 'login.open': {
        const opened = await port.trust.openLogin(e.raw)
        // the page moved on while the link was opened: nobody will decide this request
        if (signal.aborted && opened.kind === 'request') port.trust.releaseLogin(opened.request.id)
        return { ok: true, value: opened }
      }
      case 'login.confirm':
        // both stated: a value left out would be given
        return { ok: true, value: await port.trust.confirmLogin(e.request, { name: e.give.name, picture: e.give.picture }) }
      case 'login.cancel':
        return { ok: true, value: await port.trust.cancelLogin(e.request) }
      case 'login.release':
        port.trust.releaseLogin(e.request)
        return { ok: true }
      case 'login.browser':
        return { ok: (await platform.browser.open(e.url)) === 'opened' }
    }
  }
}

export interface LoginFlow {
  readonly state: LoginState
  readonly send: (e: LoginEvent) => void
}

export function useLogin(raw: string, onExit: () => void, override?: LoginState | null): LoginFlow {
  const port = usePort()
  const platform = usePlatform()
  const machine = useMemo(() => loginMachine(), [])
  const [first] = useState(() => loginStart(raw))
  const [runner, setRunner] = useState<FlowRunner<LoginState, LoginEvent> | null>(null)
  useEffect(() => {
    if (override) return
    const r = createFlowRunner(machine, first, loginExecutor(port, platform), platform)
    setRunner(r)
    return () => {
      // the page goes while a request is shown (another link, the app's navigation): it stays undecided
      const s = r.get()
      if (s.name === 'review') port.trust.releaseLogin(s.request.id)
      r.dispose()
    }
    // the runner lives as long as the page that started the flow
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const subscribe = runner ? runner.subscribe : noSubscribe
  const get = runner ? runner.get : () => override ?? first.state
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

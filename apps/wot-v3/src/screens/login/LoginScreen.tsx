// Login at a service (EXPERIMENTAL, flows/login.ts): the service by the host the library verified, the
// note that this is a trial, what of the own profile goes along (from the request as it was opened,
// never from what the app holds beside it), and the decision: log in, decline, or leave it open.
// After the decision one sentence per outcome, each saying what the app knows and no more.
// A page in the content column, like the encounter (Anton 29.10.).
import { useState } from 'react'
import { loginCanRetry, loginShared, useBackInFlow, useLogin, type LoginEvent, type LoginGive, type LoginState } from '../../hooks'
import { useI18n } from '../../i18n'
import { AlertIcon, Callout, CheckIcon, CheckRow, FlowPage, Hero, KeyIcon, OutlineAction, PersonAvatar, PrimaryAction, QuietAction, Working } from '../../ui/components'

export function LoginScreen({ raw, onExit }: { raw: string; onExit: () => void }) {
  const { state, send } = useLogin(raw, onExit)
  // system back is the flow's back (§4.1): it leaves the page, decides nothing and repeats nothing
  useBackInFlow(() => send({ type: 'back' }))
  return <LoginView state={state} send={send} />
}

const ALL: LoginGive = { name: true, picture: true }
const NONE: LoginGive = { name: false, picture: false }

/** The view of one machine state (also used by the screen catalog). */
export function LoginView({ state: s, send }: { state: LoginState; send: (e: LoginEvent) => void }) {
  const { t, f } = useI18n()
  const l = t.login
  const [withProfile, setWithProfile] = useState(true)
  const back = () => send({ type: 'back' })
  const page = (children: React.ReactNode, footer?: React.ReactNode) => (
    <FlowPage title={l.title} onBack={back} backKind="close" footer={footer}>
      {children}
    </FlowPage>
  )
  /** an end of the flow: what happened, and the ways on (the link again where that can change something) */
  const outcome = (tone: 'success' | 'warning' | 'muted', title: string, body: string, extra?: React.ReactNode) =>
    page(
      <Hero icon={tone === 'success' ? <CheckIcon /> : <AlertIcon />} tone={tone} title={title} body={body} />,
      <>
        {extra}
        {loginCanRetry(s) ? <OutlineAction label={l.again} onClick={() => send({ type: 'retry' })} /> : null}
        <PrimaryAction label={l.done} onClick={() => send({ type: 'done' })} />
      </>,
    )
  switch (s.name) {
    case 'opening':
      return page(<Working label={l.opening} />)
    case 'unopened':
      // no host: nothing of the link was verified
      return outcome('warning', l.unopenedTitle, l[`unopened.${s.reason}`])
    case 'review':
    case 'sending': {
      const host = s.request.host
      // a refusal under way shares nothing: the page says what was decided, and no preview
      if (s.name === 'sending' && s.choice === 'decline') {
        return page(
          <>
            <Hero icon={<KeyIcon />} tone="muted" title={f(l.declining, { host })} />
            <Working label={l.sending} />
          </>,
        )
      }
      const busy = s.name === 'sending'
      const offered = s.request.profile
      const hasProfile = offered.name !== undefined || offered.picture !== undefined
      // one source for the preview and the decision: the request as opened, under the switch before the
      // decision and under what was decided after it
      const give = s.name === 'review' ? (withProfile ? ALL : NONE) : s.give
      const shown = loginShared(s.request, give)
      const shares = shown.name !== undefined || shown.picture !== undefined
      const shareLabel = offered.name !== undefined && offered.picture !== undefined ? l.withProfile : offered.name !== undefined ? l.withName : l.withPicture
      return page(
        <>
          <Hero icon={<KeyIcon />} title={f(l.ask, { host })} body={f(l.checked, { host })} />
          <Callout tone="warning">
            <strong className="font-semibold">{l.experimental}. </strong>
            {l.experimentalNote}
          </Callout>
          {s.name === 'review' && s.changed ? <Callout tone="info">{l.changed}</Callout> : null}
          <section className="space-y-1.5" aria-label={f(l.shares, { host })}>
            <p className="px-1 text-xs text-muted-foreground">{f(l.shares, { host })}</p>
            <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-4 py-3">
              <PersonAvatar name={shown.name ?? '?'} image={shown.picture ?? null} size={44} />
              <span className="min-w-0 flex-1 text-sm">
                {shares ? <span className="font-medium">{shown.name ?? l.pictureOnly}</span> : <span className="text-muted-foreground">{l.sharesNothing}</span>}
              </span>
            </div>
          </section>
          {hasProfile ? <CheckRow label={shareLabel} checked={shares} onChange={s.name === 'review' ? setWithProfile : () => undefined} /> : null}
          {busy ? <Working label={l.sending} /> : null}
        </>,
        <>
          <PrimaryAction label={l.confirm} busy={busy} disabled={busy} onClick={() => send({ type: 'confirm', give })} />
          <OutlineAction label={l.decline} disabled={busy} onClick={() => send({ type: 'decline' })} />
          <QuietAction label={t.common.back} disabled={busy} onClick={back} />
        </>,
      )
    }
    case 'returning':
      return page(<Working label={l.returning} />)
    case 'accepted': {
      const host = s.request.host
      const text = s.returned === 'opened' ? l.acceptedOpened : s.returned === 'failed' ? l.acceptedOpenFailed : l.acceptedOther
      // same-device: the way back stays on the page as a tap of the person's own (a blocked tab, a
      // browser that did not come to the front)
      return outcome('success', f(l.acceptedTitle, { host }), f(text, { host }), s.url ? <OutlineAction label={f(l.backTo, { host })} onClick={() => send({ type: 'return' })} /> : null)
    }
    case 'declined':
      return outcome('muted', f(l.declinedTitle, { host: s.request.host }), f(l.declinedBody, { host: s.request.host }))
    case 'answered': {
      const host = s.request.host
      if (s.choice === 'decline') return outcome('warning', f(s.status === 400 ? l.answeredDeclineRefused : l.answeredDeclineOther, { host }), f(l.answeredDeclineBody, { host }))
      if (s.status !== 400) return outcome('warning', f(l.answeredOther, { host }), f(l.answeredOtherBody, { host }))
      return outcome('warning', f(l.answeredRefused, { host }), f(l[`verdict.${s.verdict ?? 'none'}`], { host }))
    }
    case 'unconfirmed':
      return outcome('warning', f(l.unconfirmedTitle, { host: s.request.host }), f(s.choice === 'confirm' ? l.unconfirmedConfirm : l.unconfirmedDecline, { host: s.request.host }))
    case 'decided-unsent': {
      const host = s.request.host
      return outcome('warning', l.unsentTitle, `${l[`unsent.${s.why}`]}${s.choice === 'confirm' ? ` ${f(l.unsentAgain, { host })}` : ''}`)
    }
    case 'decided-before':
      return outcome('warning', l.beforeTitle, f(l.beforeBody, { host: s.request.host }))
    case 'undecided':
      // decided through another page of the same request: that decision stands, and only this try did nothing
      if (s.code === 'request-decided') return outcome('warning', l.decidedElsewhereTitle, f(l['undecided.request-decided'], { host: s.request.host }))
      return outcome('warning', l.undecidedTitle, `${l.undecidedNote} ${f(l[`undecided.${s.code}`], { host: s.request.host })}`)
    case 'unknown-commit':
      return outcome('warning', l.unknownTitle, l.unknownBody)
    case 'local-error':
      return outcome('warning', l.errorTitle, l.errorBody)
    case 'exit':
      return null
  }
}

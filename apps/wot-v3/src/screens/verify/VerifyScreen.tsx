// Verify in person (design: verify ready/scanner/confirm/waiting/fallback/success; architecture §4.2).
// Composition only: the state comes from useVerify, texts from i18n, pieces from ui/components.
import type { ReactNode } from 'react'
import { useRef, useState } from 'react'
import { useBackInFlow, useConnections, useContact, useContacts, useCopy, useFormat, usePlatform, useProfile, useRename, useSystemBack, useVerify, type VerifyEvent, type VerifyState } from '../../hooks'
import type { ContactId } from '../../port'
import { TrustSheet } from '../contacts/TrustSheet'
import { successOffer } from './success-offer'
import { useI18n } from '../../i18n'
import { Button, DialogDescription, Input, DialogTitle, Sheet, SheetContent, useToast } from '../../ui/primitives'
import {
  AlertIcon,
  CameraIcon,
  CheckIcon,
  Callout,
  Confetti,
  Field,
  FlowPage,
  Hero,
  MutualMoment,
  KeyboardIcon,
  OutlineAction,
  PersonConfirmActions,
  PersonConfirmBody,
  PrimaryAction,
  QrCode,
  QuietAction,
  ScanIcon,
  ScannerFrame,
  firstName,
  Working,
} from '../../ui/components'

/** how long a connection the other side ended with an error is shown under the own code (the code
 *  itself lives ten minutes; a failure older than this is in the contact list and the diagnostics) */
const RECENT_FAILURE_MS = 30 * 60_000

export function VerifyScreen({
  onExit,
  override,
  onState,
  link,
  onLinkTaken,
}: {
  onExit: (s: Extract<VerifyState, { name: 'exit' }>) => void
  override?: VerifyState | null
  /** the shell follows the flow: which person it asks for, so nothing asks twice (E6, E7) */
  onState?: (s: VerifyState | null) => void
  /** a card link the app was opened with (#489), taken once the own card is shown */
  link?: string | null
  onLinkTaken?: () => void
}) {
  const { state, send, scanTarget } = useVerify(onExit, override, onState, link, onLinkTaken)
  // system back is the flow's back (§4.1): never past the flow, never out of the app from inside it
  useBackInFlow(() => send({ type: 'back' }), !override)
  return <VerifyView state={state} send={send} scanTarget={scanTarget} />
}

/** The view of one machine state (also used by the screen catalog). */
export function VerifyView({ state: s, send, scanTarget }: { state: VerifyState; send: (e: VerifyEvent) => void; scanTarget?: (el: HTMLElement | null) => void }) {
  const i18n = useI18n()
  const { t, f } = i18n
  const v = t.verify
  const fmt = useFormat()
  const { clock } = usePlatform()
  const profile = useProfile()
  const connections = useConnections()
  const contacts = useContacts()
  const copy = useCopy()
  const toast = useToast()
  const myName = profile.status === 'ready' ? (profile.value.name ?? t.contacts.unnamed) : ''
  const back = () => send({ type: 'back' })
  // `onBack: null`: no way back on this page (left out, the default way back of the flow)
  const page = (children: ReactNode, footer?: ReactNode, onBack: (() => void) | null | undefined = back, kind: 'back' | 'close' = 'close', titleHidden = false) => (
    <FlowPage title={v.title} onBack={onBack ?? undefined} backKind={kind} footer={footer} titleHidden={titleHidden}>
      {children}
    </FlowPage>
  )
  const nameOf = (n: string | null) => n ?? t.contacts.unnamed
  // the newest closed ceremony, when the other side ended it with an error a short while ago: its code
  // and the start of its text (the other app's words, unverified, quoted as such) stay readable here,
  // since the error screen is gone after "try again"; an old failure is not a banner over the own code
  const newestClosed = connections.status === 'ready' ? [...connections.value].filter((c) => c.closedAt !== null).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))[0] : undefined
  const recentFailure = newestClosed?.status === 'failed' && newestClosed.failure && clock.now() - (newestClosed.closedAt ?? 0) <= RECENT_FAILURE_MS ? newestClosed : undefined
  const failureQuote = (m: string | null) => (m ? ` „${m.length > 140 ? m.slice(0, 139) + '…' : m}“` : '')
  const link = 'hit-target relative rounded-sm text-[13px] text-muted-foreground underline underline-offset-[3px] hover:text-foreground'
  /** the shown code with its actions; also behind the camera sheet. Artboard 3: the rule under the
   *  code; copy and enter as small links, the scan in the footer */
  const readyPage = (card: VerifyState['card'], hint: Extract<VerifyState, { name: 'ready' }>['hint']) =>
    page(
      <div className="flex flex-1 flex-col items-center text-center">
        <p className="m-0 max-w-[34ch] text-sm text-pretty text-muted-foreground">{v.readyLead}</p>
        {card ? (
          <div className="mt-5 flex w-full justify-center">
            <QrCode value={card.qr} label={v.codeLabel} tooLarge={v.codeTooLarge} />
          </div>
        ) : null}
        {card ? <div className="mt-3.5 font-mono text-xs text-muted-foreground">{f(v.codeFor, { name: myName, time: fmt.time(card.expiresAt) })}</div> : null}
        <p className="m-0 mt-[18px] text-[15px] font-semibold text-pretty">{v.readyHint}</p>
        {hint ? (
          <div className="mt-4 w-full text-left">
            <Callout tone="info">{hint === 'nothing-open' ? v.nothingOpen : v.alreadyCaptured}</Callout>
          </div>
        ) : null}
        {recentFailure ? (
          <div className="mt-4 w-full text-left">
            <Callout tone="danger" role="status">
              {f(v.recentFailure, { time: fmt.time(recentFailure.closedAt ?? 0) })} <span className="font-mono text-xs">{recentFailure.failure?.code}</span>
              {failureQuote(recentFailure.failure?.message ?? null)}
            </Callout>
          </div>
        ) : null}
        <div className="min-h-4 flex-1" />
        <div className="flex flex-wrap justify-center gap-5">
          <button
            type="button"
            className={link}
            onClick={() =>
              void copy(card?.qr ?? '').then((ok) => {
                toast.show(ok ? v.copied : v.copyFailed)
              })
            }
            title={v.copyNote}
          >
            {v.copyCode}
          </button>
          <button type="button" className={link} onClick={() => send({ type: 'manual' })}>
            {v.enterCode}
          </button>
          {/* the smaller code needs a network on the other side too: the full one, the same invitation, does not */}
          {card && typeof card.compact === 'string' && card.qr === card.compact ? (
            <button type="button" className={link} onClick={() => send({ type: 'fullCode' })}>
              {v.fullCode}
            </button>
          ) : null}
        </div>
      </div>,
      <Button size="lg" className="w-full [&_svg]:size-[18px]" onClick={() => send({ type: 'scan' })}>
        <ScanIcon />
        {v.scanCode}
      </Button>,
    )

  switch (s.name) {
    case 'showing':
      return page(
        s.error ? (
          <Callout tone="danger" role="alert">
            {v.showFailed}
          </Callout>
        ) : (
          <Working label={v.showing} />
        ),
        s.error ? <PrimaryAction label={t.common.retry} onClick={() => send({ type: 'retry' })} /> : undefined,
      )
    case 'ready':
      return readyPage(s.card, s.hint)
    case 'cameraChecking':
    case 'scanning':
      return page(
        <div className="flex flex-1 flex-col">
          <ScannerFrame lead={v.scanLead} hint={v.scanHint} {...(scanTarget ? { viewportRef: scanTarget } : {})}>
            <Button variant="outline" onClick={back}>
              {v.cancelScan}
            </Button>
          </ScannerFrame>
        </div>,
      )
    case 'cameraExplain':
      // only where the platform explains before the system asks (Android, E3): a sheet over the shown
      // code, so the code and what the camera is for stay in view
      return (
        <>
          {readyPage(s.card, null)}
          <Sheet open onOpenChange={(open) => (!open ? back() : undefined)}>
            <SheetContent className="flex flex-col gap-4" data-camera-sheet>
              <span aria-hidden className="-mt-2 mb-[-4px] h-1 w-9 self-center rounded-full bg-border md:hidden" />
              <div className="flex items-start gap-3">
                <span className="flex size-12 flex-none items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--primary)_10%,transparent)] text-primary">
                  <CameraIcon className="size-6" />
                </span>
                <div className="min-w-0 flex-1">
                  <DialogTitle className="m-0 text-lg leading-snug font-bold tracking-[-0.01em] text-balance">{v.cameraExplainTitle}</DialogTitle>
                </div>
              </div>
              <DialogDescription className="m-0 text-sm leading-relaxed text-pretty text-muted-foreground">{v.cameraExplainBody}</DialogDescription>
              <div className="flex flex-col gap-2">
                <PrimaryAction label={t.common.continue} onClick={() => send({ type: 'continue' })} />
                <QuietAction label={t.common.cancel} onClick={back} />
              </div>
            </SheetContent>
          </Sheet>
        </>
      )
    case 'cameraDenied':
      return page(
        <Hero icon={<CameraIcon />} tone="warning" title={v.cameraDeniedTitle} body={v.cameraDeniedBody} />,
        <>
          <PrimaryAction label={v.openSettings} onClick={() => send({ type: 'openSettings' })} />
          <OutlineAction label={v.enterCode} icon={<KeyboardIcon />} onClick={() => send({ type: 'manual' })} />
        </>,
        back,
        'back',
      )
    case 'cameraUnavailable':
      return page(
        <Hero icon={<CameraIcon />} tone="muted" title={v.cameraUnavailableTitle} body={v.cameraUnavailableBody} />,
        <PrimaryAction label={v.enterCode} onClick={() => send({ type: 'manual' })} />,
        back,
        'back',
      )
    case 'manualEntry':
      return page(
        <>
          <h2 className="m-0 text-lg font-semibold">{v.manualTitle}</h2>
          <Field label={v.manualLabel} hint={v.manualHint}>
            {(field) => (
              <textarea
                {...field}
                value={s.text}
                rows={4}
                autoComplete="off"
                spellCheck={false}
                placeholder={v.manualPlaceholder}
                onChange={(e) => send({ type: 'text', text: e.target.value })}
                className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            )}
          </Field>
        </>,
        <PrimaryAction label={v.check} disabled={s.text.trim() === ''} onClick={() => send({ type: 'submit' })} />,
        back,
        'back',
      )
    case 'previewing':
      return page(<Working label={v.checking} />)
    case 'scanError':
      return page(
        <Hero icon={<AlertIcon />} tone="danger" title={s.code === 'connect-failed' || s.code === 'connect-failed-kept' ? v.errorTitleConnectFailed : v.errorTitle} body={v[`error.${s.code}`]} />,
        <PrimaryAction label={t.common.retry} onClick={() => send({ type: 'retry' })} />,
      )
    case 'confirm': {
      // the scanner: "not now" stores nothing, back to the own code
      return page(
        <div className="flex flex-1 flex-col">
          <PersonConfirmBody name={nameOf(s.preview.name)} when="now" />
          {/* the name is what the code states, a card's as much as a link's; a code without one says so */}
          <p className="m-0 pb-4 text-center text-xs text-muted-foreground">{s.preview.name === null ? v.connectNoNameNote : v.connectNameNote}</p>
        </div>,
        <PersonConfirmActions onConfirm={() => send({ type: 'yes' })} onNotNow={() => send({ type: 'notThem' })} />,
      )
    }
    case 'committing':
      return page(<Working label={v.committing} />, undefined, undefined)
    case 'capturing':
      // the capture goes on in the core: back is a way out while its result or a store is awaited
      return page(<Working label={v.capturing} />, undefined, back)
    case 'waiting': {
      const name = nameOf(s.name2)
      return page(
        <>
          <div className="flex items-center gap-3">
            <span className="flex size-10 flex-none items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--primary)_10%,transparent)] text-primary">
              <CheckIcon className="size-5" />
            </span>
            <div>
              <h2 className="m-0 text-lg font-semibold">{f(v.waitTitle, { name })}</h2>
              <div className="text-[13px] text-muted-foreground">→ {v.oneSidedNow}</div>
            </div>
          </div>
          <p className="m-0 text-sm text-pretty text-muted-foreground">{f(v.waitBody, { name: name.split(' ')[0] ?? name })}</p>
          <Callout tone="warning" role="status">
            <div className="flex flex-col gap-2.5">
              <span>{s.waitLong ? v.waitNoteLong : v.waitNote}</span>
              {/* the optical return path is open from the start, never behind a timer (RLTP-ENC-5680) */}
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => send({ type: 'showCode' })}>
                  {v.showCodeInstead}
                </Button>
                {s.waitLong ? (
                  <Button variant="outline" size="sm" onClick={() => send({ type: 'keepWaiting' })}>
                    {v.keepWaiting}
                  </Button>
                ) : null}
              </div>
            </div>
          </Callout>
        </>,
        <QuietAction label={v.backToChat} onClick={() => send({ type: 'leave' })} />,
        () => send({ type: 'leave' }),
      )
    }
    case 'loadingFallback':
      return page(<Working label={v.showing} />, undefined, undefined)
    case 'fallback':
    case 'backCode': {
      // the scanner's second code: the sent card of encounter-scan, or the back-code of a connection
      // ceremony without a carrier; one screen
      const name = nameOf(s.name2)
      const first = firstName(name)
      const [title, body, label, qr] = s.name === 'fallback' ? [v.fallbackTitle, f(v.fallbackBody, { name: first }), v.fallbackLabel, s.sentQr] : [f(v.backTitle, { name: first }), f(s.connections?.[s.connection]?.contactId ? v.backBody : v.backBodyNoContact, { name: first }), v.backLabel, s.qr]
      return page(
        <div className="flex flex-col items-center gap-4 text-center">
          <h2 className="m-0 text-lg font-semibold">{title}</h2>
          <p className="m-0 text-sm text-pretty text-muted-foreground">{body}</p>
          <QrCode value={qr} label={label} tooLarge={v.codeTooLarge} />
        </div>,
        <>
          {/* the back-code: back to waiting for the acceptance over the connection */}
          {s.name === 'backCode' && s.connections?.[s.connection]?.relayed !== false ? <QuietAction label={v.backKeepWaiting} onClick={() => send({ type: 'keepWaiting' })} /> : null}
          <QuietAction label={v.backToChat} onClick={() => send({ type: 'leave' })} />
        </>,
        () => send({ type: 'leave' }),
      )
    }
    case 'backing':
      return page(<Working label={v.showing} />, undefined, undefined)
    case 'readingBack':
      // read, its confirmation not published yet: said so, and back is a way out
      return page(<Working label={s.connection ? v.readBackPending : v.checking} />, undefined, s.connection ? back : undefined)
    case 'confirmationRequired':
    case 'confirmIncoming':
      // the shower, the same confirmation as the scanner's (E4): "not now" leaves the decision open
      return page(
        <PersonConfirmBody name={nameOf(s.name2)} when="now" scanned failed={s.name === 'confirmIncoming' && s.failed} />,
        <PersonConfirmActions busy={s.busy} onConfirm={() => send({ type: 'accept' })} onNotNow={() => send({ type: 'notNow' })} />,
        () => send({ type: s.name === 'confirmIncoming' ? 'notNow' : 'leave' }),
      )
    case 'connectIncoming':
      // a proposal answers the shown code: accept issues the own credential, decline tells the other
      // side no and spends the code; back leaves the request open
      return page(
        <div className="flex flex-1 flex-col">
          <PersonConfirmBody name={nameOf(s.name2)} when="now" scanned failed={s.failed} />
          <p className="m-0 pb-4 text-center text-xs text-muted-foreground">{s.name2 === null ? v.connectNoNameNote : v.connectNameNote}</p>
        </div>,
        <>
          <PrimaryAction label={v.connectYes} busy={s.busy === 'accept'} disabled={s.busy !== null} onClick={() => send({ type: 'accept' })} />
          <Button size="lg" variant="muted" className="w-full" disabled={s.busy !== null} onClick={() => send({ type: 'decline' })}>
            {v.connectNo}
          </Button>
        </>,
        () => send({ type: 'notNow' }),
      )
    case 'connecting': {
      const name = firstName(nameOf(s.name2))
      return page(
        <>
          {/* the scanner whose acceptance arrived waits only for the rest */}
          {s.role === 'scanner' && s.phase !== 'accepted' ? (
            <Hero icon={<CheckIcon />} title={f(v.connectWaitTitle, { name })} body={f(s.phase === 'unknown' ? v.connectUnknownBody : s.phase === 'foreign' ? (s.reach === 'offline' ? v.connectForeignOfflineBody : s.reach === 'unreachable' ? v.connectForeignUnreachableBody : v.connectForeignBody) : v.connectWaitBody, { name })} />
          ) : (
            <Hero icon={<CheckIcon />} title={f(v.connectFinishTitle, { name })} body={f(s.role === 'scanner' ? v.connectAcceptedBody : v.connectFinishBody, { name })} />
          )}
          {s.waitLong ? (
            <Callout tone="warning" role="status">
              <div className="flex flex-col gap-2.5">
                <span>{v.connectWaitLong}</span>
                <div>
                  <Button variant="outline" size="sm" onClick={() => send({ type: 'keepWaiting' })}>
                    {v.keepWaiting}
                  </Button>
                </div>
              </div>
            </Callout>
          ) : null}
        </>,
        undefined,
        () => send({ type: 'leave' }),
      )
    }
    case 'declined':
      return page(
        s.spent ? (
          <Hero icon={<AlertIcon />} tone="muted" title={v.declinedSpentTitle} body={f(s.kept ? v.declinedSpentBodyKept : v.declinedSpentBody, { name: firstName(nameOf(s.name2)) })} />
        ) : (
          <Hero icon={<AlertIcon />} tone="muted" title={f(v.declinedTitle, { name: firstName(nameOf(s.name2)) })} body={s.kept ? v.declinedBodyKept : v.declinedBody} />
        ),
        <PrimaryAction label={t.common.close} onClick={() => send({ type: 'done' })} />,
        () => send({ type: 'done' }),
      )
    case 'counterPending': {
      const name = nameOf(s.name2)
      return page(
        <Hero icon={<CheckIcon />} title={v.counterPendingTitle} body={f(v.counterPendingBody, { name })} />,
        <QuietAction label={v.backToChat} onClick={() => send({ type: 'leave' })} />,
        () => send({ type: 'leave' }),
      )
    }
    case 'success': {
      // artboard 2b: both avatars, one sentence, confetti for a new contact (none under reduced motion). A
      // known person met again (the contact joined into one known before): the known contact's name, recognized
      const known = s.recognized && contacts.status === 'ready' ? contacts.value.find((c) => c.id === s.contactId) : undefined
      const name = known?.name ?? nameOf(s.name2)
      return (
        <div className="relative flex min-h-0 flex-1 flex-col">
          {s.isNew ? <Confetti /> : null}
          <SuccessPage contactId={s.contactId} page={page} onDone={() => send({ type: 'done' })}>
            <MutualMoment me={myName || t.contacts.unnamed} name={name} recognized={s.recognized} />
            <SuccessActions contactId={s.contactId} name={name} onChat={() => send({ type: 'done' })} />
          </SuccessPage>
        </div>
      )
    }
    case 'exit':
      return null
  }
}

/** The success moment's two actions (Anton 30.10., A): trust, green, with the question before it,
 *  then on to the chat; or the chat quietly. Trust already given: only the chat. */
/** The success page: while a contact of another app still needs its name there is no way past the field, no
 *  close in the header (the system back is held by the field itself). */
function SuccessPage({
  contactId,
  page,
  onDone,
  children,
}: {
  contactId: ContactId
  page: (children: ReactNode, footer?: ReactNode, onBack?: (() => void) | null, kind?: 'back' | 'close', titleHidden?: boolean) => ReactNode
  onDone: () => void
  children: [ReactNode, ReactNode]
}) {
  const offer = successOffer(useContact(contactId))
  return <>{page(children[0], children[1], offer === 'name' ? null : onDone, 'close', true)}</>
}

/** A contact of another app that sent no name: the person names it here before going on; with the name
 *  saved the contact has one, and the success offers its close. */
function NameFirst({ contactId }: { contactId: ContactId }) {
  const { t } = useI18n()
  const act = useRename(contactId)
  const [value, setValue] = useState('')
  const [failed, setFailed] = useState(false)
  // the system back (and Escape) does not leave a nameless contact behind: held here while the field shows
  useSystemBack(() => true, 'hold')
  const kept = act.check(value)
  const save = async () => {
    if (kept === null) return
    setFailed(false)
    if (!(await act.save(kept)).ok) setFailed(true)
  }
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <label className="text-sm font-medium" htmlFor={`name-${contactId}`}>
        {t.verify.nameFirstLabel}
      </label>
      <p className="m-0 text-xs text-muted-foreground">{t.verify.nameFirstNote}</p>
      <Input id={`name-${contactId}`} value={value} maxLength={256} autoFocus onChange={(e) => setValue(e.target.value)} />
      {value.trim() !== '' && kept === null ? <p className="m-0 text-xs text-destructive">{t.rename.invalid}</p> : null}
      {failed ? <p className="m-0 text-xs text-destructive" role="alert">{t.rename.failed}</p> : null}
      <PrimaryAction label={t.rename.save} busy={act.busy} disabled={kept === null} onClick={() => void save()} />
    </form>
  )
}

function SuccessActions({ contactId, name, onChat }: { contactId: ContactId; name: string; onChat: () => void }) {
  const { t, f } = useI18n()
  const offer = successOffer(useContact(contactId))
  const [sheet, setSheet] = useState(false)
  const focus = useRef<HTMLElement | null>(null)
  return (
    <>
      {offer === 'name' ? (
        <NameFirst contactId={contactId} />
      ) : offer === 'close' ? (
        <PrimaryAction label={t.common.close} onClick={onChat} />
      ) : offer === 'chat' ? (
        <PrimaryAction label={t.verify.openChat} onClick={onChat} />
      ) : (
        <>
          <PrimaryAction label={f(t.verify.trustPerson, { name: firstName(name) })} variant="success" onClick={() => setSheet(true)} />
          <QuietAction label={t.verify.trustNotNow} onClick={onChat} />
        </>
      )}
      {sheet ? <TrustSheet contactId={contactId} name={name} mode="on" open onClose={() => setSheet(false)} onDone={onChat} fallbackFocus={focus} /> : null}
    </>
  )
}

// Contact details behind the conversation head (messenger pattern; design stack kind "contact"):
// verification and trust from the library views, the counter-step, verify again.
import { useRef, useState } from 'react'
import type { ContactDetail, ContactId } from '../../port'
import { useConnectivity, useContact, useFormat, useNav } from '../../hooks'
import { useI18n } from '../../i18n'
import { Button } from '../../ui/primitives'
import {
  ActionList,
  BanIcon,
  BlockedBadge,
  CarriageLine,
  CenteredNote,
  CheckIcon,
  ChevronLeftIcon,
  ContactsIcon,
  DetailLine,
  DetailSection,
  MessageIcon,
  PencilIcon,
  PersonAvatar,
  ReportIcon,
  SendIcon,
  TrustBadge,
  VerificationBadge,
  VerifyIcon,
} from '../../ui/components'
import { BlockSheet } from './BlockSheet'
import { CounterSheet } from './CounterSheet'
import { RenameSheet } from './RenameSheet'
import { TrustSection } from './TrustSection'

export function ContactDetailScreen({ contactId }: { contactId: ContactId }) {
  const { t } = useI18n()
  const contact = useContact(contactId)
  const { send } = useNav()
  if (contact.status !== 'ready' || contact.value === null) {
    return <CenteredNote text={contact.status === 'loading' ? t.shell.loading : t.chat.notFound} />
  }
  return <ContactDetailView contact={contact.value} onBack={() => send({ type: 'back' })} />
}

export function ContactDetailView({ contact: c, onBack }: { contact: ContactDetail; onBack: () => void }) {
  const { t, f } = useI18n()
  const d = t.contactDetail
  const fmt = useFormat()
  const { send } = useNav()
  const [counter, setCounter] = useState(false)
  const [blockSheet, setBlockSheet] = useState<'block' | 'unblock' | null>(null)
  const [renaming, setRenaming] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const connectivity = useConnectivity()
  const carriage = connectivity.carriage[c.id]
  const notConfigured = connectivity.carrier === 'not-configured'
  const name = c.name ?? t.contacts.unnamed
  const date = c.metAt === null ? d.unknownDate : fmt.date(c.metAt)
  const verLine = (() => {
    switch (c.verification) {
      case 'mutual':
        // a contact of another app: connected in the connection ceremony, no encounter record
        if (!c.channel) return { main: f(d['ver.connected'], { date }), sub: d['ver.connectedSub'] }
        return { main: f(d['ver.mutual'], { date }), sub: c.lastMetAt !== null && c.metAt !== null && c.lastMetAt > c.metAt ? f(d['ver.mutualRemet'], { date: fmt.date(c.lastMetAt) }) : d['ver.mutualSub'] }
      case 'link':
        return { main: f(d['ver.link'], { date }), sub: d['ver.linkSub'] }
      case 'incoming':
        return { main: f(d['ver.incoming'], { name, date }), sub: d['ver.incomingSub'] }
      case 'outgoing':
        return { main: f(d['ver.outgoing'], { name, date }), sub: d['ver.outgoingSub'] }
      case 'met':
        return { main: f(d['ver.met'], { name, date }), sub: null }
      case 'introduced':
        return { main: d['ver.introduced'], sub: d['ver.introducedSub'] }
    }
  })()
  return (
    <section aria-label={name} className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
      <header className="flex flex-none items-center gap-2 px-3 pt-3 pb-2">
        <button type="button" onClick={onBack} aria-label={t.nav.back} className="hit-target relative flex size-11 flex-none items-center justify-center rounded-md hover:bg-muted md:size-9">
          <ChevronLeftIcon className="size-5" />
        </button>
        <h1 className="m-0 truncate text-[15px] font-semibold">{name}</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex w-full max-w-[640px] flex-col gap-5 px-4 pt-2 pb-6">
          <div className="flex flex-col items-center gap-2 pt-2 pb-1 text-center">
            <PersonAvatar name={name} image={c.image} size={56} dashed={c.verification === 'introduced'} />
            <h2 ref={heading} tabIndex={-1} className="m-0 text-xl font-bold tracking-[-0.01em] outline-none">
              {name}
            </h2>
            {/* the own name differs from what the person calls themselves in their signed profile */}
            {c.ownName !== null && c.profileName !== null && c.ownName !== c.profileName ? (
              <p className="m-0 text-sm text-muted-foreground">{f(d.callsThemselves, { name: c.profileName })}</p>
            ) : null}
            <div className="flex flex-wrap justify-center gap-1.5">
              <VerificationBadge verification={c.verification} size="md" />
              {c.blocked ? <BlockedBadge size="md" /> : <TrustBadge trust={c.trust} withWord />}
            </div>
          </div>
          <DetailSection title={d.verification} icon={<CheckIcon />}>
            <DetailLine main={verLine.main} sub={verLine.sub} />
            {!c.channel ? <p className="m-0 text-xs text-pretty text-muted-foreground">{d.noChannel}</p> : null}
            {c.actions.counterVerify.ok ? (
              <div className="flex">
                <Button onClick={() => setCounter(true)}>{d.counterVerify}</Button>
              </div>
            ) : null}
          </DetailSection>
          <TrustSection contact={c} name={name} fallbackFocus={heading} />
          {/* contacts in common: what the contact's star says (Trust §5), shown only when it names someone */}
          {c.sharedContacts && c.sharedContacts.length > 0 ? (
            <DetailSection title={d.sharedContacts} icon={<ContactsIcon />}>
              <DetailLine main={c.sharedContacts.map((x) => x.name ?? t.contacts.unnamed).join(', ')} sub={f(d.sharedContactsSub, { name })} />
            </DetailSection>
          ) : null}
          {carriage || notConfigured ? (
            <DetailSection title={t.transport.section} icon={<SendIcon />}>
              <CarriageLine mode={carriage} notConfigured={notConfigured} />
            </DetailSection>
          ) : null}
          <section aria-labelledby={`${c.id}-actions`} className="flex flex-none flex-col gap-2">
            <h2 id={`${c.id}-actions`} className="m-0 px-1 text-[11px] font-semibold tracking-[.08em] text-muted-foreground uppercase">{d.actions}</h2>
            <ActionList
              rows={[
                ...(c.channel ? [{ icon: <MessageIcon />, label: d.openChat, onClick: () => send({ type: 'open', route: { kind: 'chat', key: `c:${c.id}` } }) }] : []),
                ...(c.actions.rename.ok ? [{ icon: <PencilIcon />, label: d.rename, onClick: () => setRenaming(true) }] : []),
                ...(c.actions.verifyAgain.ok && c.verification !== 'incoming' ? [{ icon: <VerifyIcon />, label: d.verifyAgain, onClick: () => send({ type: 'push', route: { kind: 'verify' } }) }] : []),
                ...(c.actions.unblock.ok ? [{ icon: <BanIcon />, label: t.block.unblockAction, onClick: () => setBlockSheet('unblock') }] : []),
              ]}
            />
            <ActionList
              rows={[
                ...(c.actions.report.ok
                  ? [{ icon: <ReportIcon />, label: c.blocked ? t.report.actionBlocked : t.report.action, tone: 'destructive' as const, onClick: () => send({ type: 'push', route: { kind: 'report', id: c.id } }) }]
                  : []),
                ...(c.actions.block.ok ? [{ icon: <BanIcon />, label: t.block.action, tone: 'destructive' as const, onClick: () => setBlockSheet('block') }] : []),
              ]}
            />
          </section>
        </div>
      </div>
      {renaming ? <RenameSheet contactId={c.id} ownName={c.ownName} shownName={c.name} open onClose={() => setRenaming(false)} fallbackFocus={heading} /> : null}
      {blockSheet ? <BlockSheet contactId={c.id} name={name} mode={blockSheet} open onClose={() => setBlockSheet(null)} fallbackFocus={heading} /> : null}
      {/* mounted while open, whatever the availability does meanwhile (an in-flight counter-step) */}
      {counter || c.actions.counterVerify.ok ? <CounterSheet contactId={c.id} name={name} open={counter} onClose={() => setCounter(false)} fallbackFocus={heading} /> : null}
    </section>
  )
}

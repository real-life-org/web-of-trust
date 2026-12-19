// A 1:1 conversation (design: isChat). The head opens the contact details (messenger pattern);
// an open encounter-confirm card opens the counter sheet, or declines quietly (handshake UX A2: on
// this device only, the other person is not told). Group conversations follow.
import { useRef, useState } from 'react'
import type { ContactId, ConversationItem, ConversationKey, Decision, DecisionId, MessageItem } from '../../port'
import { clipText, useContact, useContacts, useConversation, useAnswerInvite, useDecisions, useDecline, useDraft, useFormat, useNav } from '../../hooks'
import { useI18n, type I18n } from '../../i18n'
import { deliveryWord } from './delivery-word'
import { openingAnchor } from './first-unread'
import {
  CenteredNote,
  ChatHeader,
  Composer,
  DECISION_GLYPH,
  DayDivider,
  DecisionCard,
  MessageBubble,
  SYSTEM_GLYPH,
  SystemLine,
  ThreadItem,
  ThreadScroller,
} from '../../ui/components'
import { CounterSheet } from '../contacts/CounterSheet'

function firstName(name: string): string {
  return name.split(' ')[0] ?? name
}

function authorKey(m: MessageItem): string {
  const a = m.author
  return a.kind === 'self' ? 'self' : a.kind === 'contact' ? `c:${a.contactId}` : `m:${a.handle}`
}

function decisionTexts(d: Decision, names: ReadonlyMap<string, string>, { t, f }: I18n) {
  const name = (id: string) => names.get(id) ?? t.contacts.unnamed
  switch (d.kind) {
    case 'encounter-confirm': {
      const x = t.decision['encounter-confirm']
      return { kind: x.kind, title: f(x.title, { name: name(d.contactId) }), sub: f(x.sub, { name: name(d.contactId) }), cta: x.cta }
    }
    case 'connect-confirm': {
      const x = t.decision['connect-confirm']
      return { kind: x.kind, title: f(x.title, { name: d.name ?? t.contacts.unnamed }), sub: x.sub, cta: x.cta }
    }
    case 'group-invite': {
      const x = t.decision['group-invite']
      const inviter = name(d.inviterId)
      return {
        kind: x.kind,
        title: d.groupName === null ? f(x.titleUnknown, { name: inviter }) : f(x.title, { group: d.groupName }),
        sub: f(x.sub, { name: inviter }),
        cta: x.cta,
      }
    }
    case 'vouch': {
      const x = t.decision.vouch
      const missing = d.need - d.have
      const values = { name: d.memberName ?? t.contacts.unnamed, have: d.have, need: d.need, missing }
      return { kind: x.kind, title: f(x.title, values), sub: f(missing === 1 ? x.subOneMissing : x.sub, values), cta: x.cta }
    }
    case 'introduction': {
      const x = t.decision.introduction
      return { kind: x.kind, title: f(x.title, { name: name(d.introducerId), label: d.label ?? '' }), sub: x.sub, cta: x.cta }
    }
  }
}

export function ConversationScreen({ conversationKey }: { conversationKey: ConversationKey }) {
  const i18n = useI18n()
  const { t, f } = i18n
  const fmt = useFormat()
  const { send } = useNav()
  const conversation = useConversation(conversationKey)
  const contactId = (conversationKey.startsWith('c:') ? conversationKey.slice(2) : '') as ContactId
  const contact = useContact(contactId)
  const contacts = useContacts()
  const decisions = useDecisions()
  const [counterFor, setCounterFor] = useState<ContactId | null>(null)
  const decline = useDecline()
  const [declineFailed, setDeclineFailed] = useState<DecisionId | null>(null)
  const invite = useAnswerInvite()
  const [inviteFailed, setInviteFailed] = useState<DecisionId | null>(null)
  const threadFocus = useRef<HTMLDivElement>(null)
  const draft = useDraft(conversationKey)
  // the first unread message at open: taken once, from the list's summary (the port names it), before the open
  // conversation marks everything read (useConversation); the thread opens there (ThreadScroller).
  // Derived state, set during the render that first has the conversation (React re-renders before
  // committing, so the thread never mounts without it).
  const [anchor, setAnchor] = useState<string | null | undefined>(undefined)

  if (conversation.status !== 'ready') {
    return <CenteredNote text={conversation.status === 'loading' ? t.shell.loading : t.chat.notFound} />
  }
  const c = conversation.value
  const blocked = !c.composer.ok && c.composer.reason === 'blocked'
  const detail = contact.status === 'ready' ? contact.value : null
  const name = c.title ?? t.contacts.unnamed
  const names = new Map<string, string>(
    contacts.status === 'ready' ? contacts.value.map((x) => [x.id, x.name ?? t.contacts.unnamed] as const) : [],
  )
  const openDecisions = new Map<string, Decision>(decisions.status === 'ready' ? decisions.value.map((d) => [d.id, d] as const) : [])

  const messages = c.items
  if (anchor === undefined) setAnchor(contacts.status === 'ready' ? openingAnchor(contacts.value, conversationKey) : null)
  const latest = (() => {
    const last = messages.at(-1)
    return last && last.kind !== 'day' ? { id: last.id, mine: last.kind === 'message' && last.author.kind === 'self' } : null
  })()
  const render = (item: ConversationItem, i: number) => {
    switch (item.kind) {
      case 'day':
        return <DayDivider key={item.id} label={fmt.dayLabel(item.day)} />
      case 'system': {
        const g = SYSTEM_GLYPH[item.system]
        const values = { name: item.subject ? (names.get(item.subject) ?? '') : '', ...item.values }
        return <SystemLine key={item.id} glyph={g.glyph} tone={g.tone} text={f(t.system[item.system], values)} />
      }
      case 'decision': {
        const d = openDecisions.get(item.decision)
        if (!d || item.resolution !== null) {
          const r = item.resolution
          const own = r?.basis === 'own-act' ? (r.choice === 'accept' ? (item.of === 'group-invite' ? (item.groupName ? f(t.decision['group-invite'].acceptedInto, { group: item.groupName }) : t.decision['group-invite'].accepted) : t.decision.resolvedAccept) : r.choice === 'decline' ? t.decision.resolvedDecline : null) : null
          return <SystemLine key={item.id} glyph={own && r?.choice === 'accept' ? '✓' : '·'} tone="muted" text={own ?? t.decision.resolved} />
        }
        const g = DECISION_GLYPH[d.kind]
        // an invitation into a group: accept or decline on the card itself. Accepting sends the consent
        // to the inviter; declining closes it here and the inviter is not told
        if (d.kind === 'group-invite') {
          const x = t.decision['group-invite']
          const free = d.state === 'open' && invite.busy === null
          const answer = (choice: 'accept' | 'decline') => () => {
            if (!free) return
            setInviteFailed(null)
            void invite.run(d.id, choice).then((r) => setInviteFailed(r.ok ? null : d.id))
          }
          return (
            <DecisionCard
              key={item.id}
              glyph={g.glyph}
              tone={g.tone}
              resolved={null}
              {...decisionTexts(d, names, i18n)}
              onAction={answer('accept')}
              secondary={{ label: x.decline, note: f(x.declineNote, { name: firstName(names.get(d.inviterId) ?? t.contacts.unnamed) }), onClick: answer('decline') }}
              busy={!free}
              error={inviteFailed === d.id ? x.failed : null}
            />
          )
        }
        const open = d.kind === 'encounter-confirm' && d.state === 'open' && decline.busy === null
        const onAction = open ? () => setCounterFor(d.contactId) : undefined
        // A2: a quiet second action; the request closes here only, nothing is sent, the counter-step stays
        // possible from the contact detail. Not in the confirmation sheet (E4: there only "not now").
        const secondary =
          d.kind === 'encounter-confirm'
            ? {
                label: t.decision['encounter-confirm'].decline,
                note: f(t.decision['encounter-confirm'].declineNote, { name: firstName(names.get(d.contactId) ?? t.contacts.unnamed) }),
                onClick: () => {
                  if (!open) return
                  setDeclineFailed(null)
                  void decline.run(d.id).then((r) => setDeclineFailed(r.ok ? null : d.id))
                },
              }
            : null
        return (
          <DecisionCard
            key={item.id}
            glyph={g.glyph}
            tone={g.tone}
            resolved={null}
            {...decisionTexts(d, names, i18n)}
            {...(onAction ? { onAction } : {})}
            secondary={secondary}
            busy={d.kind === 'encounter-confirm' && !open}
            error={declineFailed === d.id ? t.decision['encounter-confirm'].declineFailed : null}
          />
        )
      }
      case 'message': {
        const prev = messages[i - 1]
        const next = messages[i + 1]
        const runStart = !(prev?.kind === 'message' && authorKey(prev) === authorKey(item))
        const lastOfRun = !(next?.kind === 'message' && authorKey(next) === authorKey(item))
        const mine = item.author.kind === 'self'
        const word = mine ? deliveryWord(item.delivery, i18n, first, blocked) : null
        const time = fmt.time(item.at)
        const phase = item.delivery?.phase
        const warn = phase === 'failed' || phase === 'held' || phase === 'expired'
        const q = item.replyTo
        return (
          <MessageBubble
            key={item.id}
            mine={mine}
            text={item.text}
            runStart={runStart}
            meta={lastOfRun || warn ? (word ? `${time} · ${word}` : time) : null}
            metaStrong={phase === 'delivered'}
            metaWarning={warn}
            quote={q ? { author: q.author.kind === 'self' ? t.contacts.you : (q.author.kind === 'contact' ? q.author.name : null) ?? t.contacts.unnamed, text: q.text } : null}
            action={
              // a message a block kept unsent: sent again only by the person, as a new message, once the contact can be written to
              phase === 'failed' || (item.delivery?.phase === 'held' && item.delivery.reason === 'blocked' && c.composer.ok)
                ? { label: t.chat.sendAsNew, onClick: () => draft.resend(item.text) }
                : phase === 'expired'
                  ? { label: t.chat.sendExpiredAsNew, onClick: () => draft.resend(item.text) }
                  : null
            }
          />
        )
      }
    }
  }

  const first = firstName(name)
  // the sender status of the latest own message, announced politely when it changes (review 421 R1-7)
  const lastOwn = [...messages].reverse().find((i): i is MessageItem => i.kind === 'message' && i.author.kind === 'self')
  const announce = lastOwn ? deliveryWord(lastOwn.delivery, i18n, first, blocked) : null
  return (
    <>
      <ChatHeader
        name={name}
        {...(detail ? { verification: detail.verification, trust: detail.trust, blocked: detail.blocked } : {})}
        onBack={() => send({ type: 'back' })}
        {...(detail ? { onDetails: () => send({ type: 'push', route: { kind: 'contact', id: detail.id } }) } : {})}
      />
      <span className="sr-only" role="status" aria-live="polite">
        {announce ?? ''}
      </span>
      <div ref={threadFocus} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
        <ThreadScroller anchor={anchor ?? null} latest={latest}>
          {messages.map((item, i) => (
            <ThreadItem key={item.id} id={item.id}>
              {render(item, i)}
            </ThreadItem>
          ))}
        </ThreadScroller>
      </div>
      <Composer
        placeholder={f(t.chat.messageTo, { name: first })}
        note={
          !c.composer.ok && c.composer.reason === 'blocked'
            ? f(t.block.conversationNote, { name: first })
            : draft.unsent !== null
              ? f(t.chat.unsent, { text: clipText(draft.unsent, 40) })
            : draft.tooLong
              ? t.chat.tooLong
              : draft.error
                ? t.chat.sendFailed
                : detail?.verification === 'outgoing'
                  ? f(t.chat.notOnlineYet, { name: first })
                  : null
        }
        noteAction={draft.unsent !== null ? { label: t.chat.unsentRestore, onClick: draft.restoreUnsent } : null}
        lockedReason={c.composer.ok ? null : c.composer.reason === 'blocked' ? t.chat.composerBlocked : t.chat.composerLocked}
        value={draft.text}
        onChange={draft.setText}
        onSend={draft.send}
        sendDisabled={draft.tooLong}
      />
      {counterFor ? <CounterSheet contactId={counterFor} name={names.get(counterFor) ?? t.contacts.unnamed} open onClose={() => setCounterFor(null)} fallbackFocus={threadFocus} /> : null}
    </>
  )
}

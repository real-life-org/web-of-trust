import type { ReactNode } from 'react'
import type { TrustState, Verification } from '../../port'
import { useI18n } from '../../i18n'
import { cn } from '../primitives'
import { PersonAvatar } from './PersonAvatar'
import { BlockedBadge, TrustBadge, VerificationBadge } from './StatusBadges'

export interface ConversationRowProps {
  name: string
  /** the profile picture (checked data URL), else the initial */
  image?: string | null
  verification?: Verification
  trust?: TrustState
  /** "group" draws the rounded-square avatar */
  kind: 'contact' | 'group'
  time: string
  preview: string
  /** an open decision waits in this conversation: amber preview and dot */
  pending: boolean
  unread: number
  selected?: boolean
  /** blocked on this device: a badge, no preview of their messages (the adapter shows none) */
  blocked?: boolean
  onSelect?: () => void
  /** an action beside the row (the contact list: trust), outside the row's button */
  action?: ReactNode
}

/** A messenger row: avatar, name with status badges, time, preview, unread count or pending dot. */
export function ConversationRow(p: ConversationRowProps) {
  const { t, f } = useI18n()
  const row = (
    <button
      type="button"
      onClick={p.onSelect}
      aria-current={p.selected ? 'true' : undefined}
      className={cn(
        'flex w-full min-w-0 items-center gap-3 px-3.5 py-3 text-left text-inherit transition-colors hover:bg-muted',
        p.selected && 'bg-accent hover:bg-accent',
      )}
    >
      <PersonAvatar name={p.name} image={p.image ?? null} shape={p.kind === 'group' ? 'square' : 'circle'} dashed={p.verification === 'introduced'} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate font-semibold">{p.name}</span>
          {p.verification ? <VerificationBadge verification={p.verification} /> : null}
          {p.blocked ? <BlockedBadge /> : p.trust ? <TrustBadge trust={p.trust} /> : null}
          <span className={cn('ml-auto shrink-0 pl-1.5 text-xs', p.unread > 0 ? 'text-primary' : 'text-muted-foreground')}>
            {p.time}
          </span>
        </span>
        {/* the line keeps room for the action, so the unread count stands beside it and not under it */}
        <span className={cn('flex min-w-0 items-center gap-2', p.action && 'pr-11')}>
          <span className={cn('min-w-0 flex-1 truncate text-[13px]', p.pending ? 'text-warning-strong' : 'text-muted-foreground')}>
            {p.preview}
          </span>
          {p.unread > 0 ? (
            <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-bold text-primary-foreground">
              <span aria-hidden>{p.unread}</span>
              <span className="sr-only">{f(t.contacts.unread, { count: p.unread })}</span>
            </span>
          ) : p.pending ? (
            <span title={t.contacts.decisionOpen} className="size-[9px] shrink-0 rounded-full bg-warning">
              <span className="sr-only">{t.contacts.decisionOpen}</span>
            </span>
          ) : null}
        </span>
      </span>
    </button>
  )
  if (!p.action) return row
  // the action sits at the bottom right, under the time (Anton 30.10.: the time of the last message
  // stays at the top right); the row keeps room for it
  return (
    <div className={cn('relative', p.selected && 'bg-accent')}>
      {row}
      <div className="absolute right-3.5 bottom-2.5 flex items-center">{p.action}</div>
    </div>
  )
}

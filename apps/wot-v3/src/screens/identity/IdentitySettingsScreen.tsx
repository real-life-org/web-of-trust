// Profile tab (canvas "Profil", rows as in Signal, Anton 29.10.): who you are at the top (avatar and
// name as your contacts see them), then the security rows (protection = password and biometrics, lock
// now) with the seed hint, then "Delete identity" in a card of its own, red; in a build with the
// interop probe, a developer row. Every row has its icon.
import { useIdentity, useInteropProbe, useLogins, useNav, useProfile } from '../../hooks'
import { useI18n } from '../../i18n'
import { ActionList, KeyIcon, ListHeader, LockIcon, PencilIcon, PersonAvatar, ShieldIcon, TrashIcon } from '../../ui/components'

function SectionLabel({ id, children }: { id: string; children: string }) {
  return (
    <h2 id={id} className="m-0 px-1 text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
      {children}
    </h2>
  )
}

export function IdentitySettingsScreen({ onChangeProtection, onDelete, onLock }: { onChangeProtection: () => void; onDelete: () => void; onLock: () => void }) {
  const { t } = useI18n()
  const identity = useIdentity()
  const profile = useProfile()
  const mode = identity.status === 'unlocked' ? identity.protection : null
  const { probe } = useInteropProbe()
  const { send } = useNav()
  const logins = useLogins()
  const me = profile.status === 'ready' ? profile.value : null
  const name = me?.name ?? t.contacts.unnamed
  return (
    <>
      <ListHeader title={t.nav.profile} />
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-4 pb-6">
        {me ? (
          <section aria-labelledby="profile-me" className="flex flex-col gap-2">
            <h2 id="profile-me" className="sr-only">
              {t.profileTab.me}
            </h2>
            <div className="flex items-center gap-4 rounded-xl border border-border bg-card px-4 py-4">
              <PersonAvatar name={name} image={me.image} size={56} />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-lg font-semibold">{name}</span>
                <span className="truncate font-mono text-xs text-muted-foreground">{me.anchorShort}</span>
              </div>
              {/* the edit of name and picture sits in the card itself (Anton 30.10.), not as a row below */}
              <button
                type="button"
                aria-label={t.profileTab.editName}
                onClick={() => send({ type: 'push', route: { kind: 'profile-name' } })}
                className="hit-target relative -mr-1 flex size-9 flex-none items-center justify-center self-start rounded-md text-muted-foreground hover:bg-muted hover:text-foreground [&_svg]:size-[18px] [&_svg]:stroke-[1.75]"
              >
                <PencilIcon />
              </button>
            </div>
          </section>
        ) : null}
        <section aria-labelledby="profile-security" className="flex flex-col gap-2">
          <SectionLabel id="profile-security">{t.profileTab.security}</SectionLabel>
          <ActionList
            rows={[
              ...(mode ? [{ icon: <ShieldIcon />, label: t.profileTab.protection, value: t.protection.mode[mode], onClick: onChangeProtection }] : []),
              { icon: <LockIcon />, label: t.profileTab.lock, onClick: onLock },
            ]}
          />
          <p className="m-0 px-1 text-[13px] text-pretty text-muted-foreground">{t.profileTab.seedHint}</p>
        </section>
        {/* the login at services (experimental): what the device holds, not where the person is logged in */}
        {logins.length > 0 ? (
          <section aria-labelledby="profile-logins" className="flex flex-col gap-2">
            <SectionLabel id="profile-logins">{t.profileTab.logins}</SectionLabel>
            <ul className="m-0 flex list-none flex-col overflow-hidden rounded-xl border border-border bg-card p-1.5">
              {logins.map((s) => (
                <li key={s.host} className="flex min-h-11 items-center gap-3.5 px-3 py-2.5 text-[15px]">
                  <span className="flex-none [&_svg]:size-[18px] [&_svg]:stroke-[1.75]">
                    <KeyIcon />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{s.host}</span>
                  {s.deactivated ? <span className="flex-none text-sm text-muted-foreground">{t.profileTab.loginDeactivated}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <section aria-labelledby="profile-identity" className="flex flex-col gap-2">
          <SectionLabel id="profile-identity">{t.profileTab.identity}</SectionLabel>
          <ActionList rows={[{ icon: <TrashIcon />, label: t.profileTab.delete, tone: 'destructive', onClick: onDelete }]} />
        </section>
        <section aria-labelledby="profile-developer" className="flex flex-col gap-2">
          <SectionLabel id="profile-developer">{t.profileTab.developer}</SectionLabel>
          <ActionList
            rows={[
              { icon: <ShieldIcon />, label: t.profileTab.diagnostics, onClick: () => send({ type: 'push', route: { kind: 'diagnostics' } }) },
              ...(probe ? [{ icon: <KeyIcon />, label: t.profileTab.interop, onClick: () => send({ type: 'push', route: { kind: 'interop' } }) }] : []),
            ]}
          />
        </section>
      </div>
    </>
  )
}

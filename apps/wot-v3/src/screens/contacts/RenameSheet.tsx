// The person's own name for a contact, from the contact detail: kept on this device, never sent. Saving an
// empty field is not offered; "remove" clears the own name, and the profile's name shows again.
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { ContactId } from '../../port'
import { useRename } from '../../hooks'
import { useI18n } from '../../i18n'
import { DialogDescription, DialogTitle, Input, Sheet, SheetContent } from '../../ui/primitives'
import { Callout, PrimaryAction, QuietAction } from '../../ui/components'

export function RenameSheet({
  contactId,
  ownName,
  shownName,
  open,
  onClose,
  fallbackFocus,
}: {
  contactId: ContactId
  ownName: string | null
  /** the name the contact is shown under now, for the field's placeholder */
  shownName: string | null
  open: boolean
  onClose: () => void
  fallbackFocus: RefObject<HTMLElement | null>
}) {
  const { t } = useI18n()
  const r = t.rename
  const act = useRename(contactId)
  const [value, setValue] = useState(ownName ?? '')
  const [failed, setFailed] = useState(false)
  const opener = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (open && typeof document !== 'undefined') opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }, [open])
  const kept = act.check(value)
  const save = async (name: string | null) => {
    setFailed(false)
    const res = await act.save(name)
    if (res.ok) onClose()
    else setFailed(true)
  }
  return (
    <Sheet open={open} onOpenChange={(o) => (!o ? onClose() : undefined)}>
      <SheetContent
        className="flex flex-col gap-4"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          const target = opener.current?.isConnected ? opener.current : fallbackFocus.current
          target?.focus()
        }}
      >
        <DialogTitle className="m-0 text-lg leading-snug font-bold text-balance">{r.title}</DialogTitle>
        <DialogDescription className="m-0 text-sm text-pretty text-muted-foreground">{r.body}</DialogDescription>
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (kept !== null && kept !== ownName) void save(kept)
          }}
        >
          <Input aria-label={r.field} value={value} placeholder={shownName ?? r.field} maxLength={256} autoFocus onChange={(e) => setValue(e.target.value)} />
          {value.trim() !== '' && kept === null ? <p className="m-0 text-xs text-destructive">{r.invalid}</p> : null}
        </form>
        {failed ? (
          <Callout tone="danger" role="alert">
            {r.failed}
          </Callout>
        ) : null}
        <div className="flex flex-col gap-2">
          <PrimaryAction label={r.save} busy={act.busy} disabled={kept === null || kept === ownName} onClick={() => kept !== null && void save(kept)} />
          {ownName !== null ? <QuietAction label={r.remove} onClick={() => void save(null)} /> : null}
          <QuietAction label={t.common.cancel} onClick={onClose} />
        </div>
      </SheetContent>
    </Sheet>
  )
}

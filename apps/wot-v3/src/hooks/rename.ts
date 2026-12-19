// The person's own name for a contact (lib 0.49 `rename`, `sharedConnectRename`): kept on this device, never
// sent; `check` is the rule a name must meet, read from the port so the screen and the core judge alike.
import { useCallback, useState } from 'react'
import type { ContactId, Result } from '../port'
import { usePort } from './context'

export function useRename(contactId: ContactId): { readonly busy: boolean; check(raw: string): string | null; save(name: string | null): Promise<Result> } {
  const port = usePort()
  const [busy, setBusy] = useState(false)
  const save = useCallback(
    async (name: string | null) => {
      setBusy(true)
      try {
        return await port.trust.renameContact(contactId, name).done
      } finally {
        setBusy(false)
      }
    },
    [port, contactId],
  )
  return { busy, check: (raw) => port.trust.contactName(raw), save }
}

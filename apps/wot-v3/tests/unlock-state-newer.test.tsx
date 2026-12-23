// The unlock screen over a stock a newer version stored (the bundle fell back behind it, e.g. a live update
// rolled back): the way on is the update. Restoring and deleting lose the stock, so neither is the
// recommended step there; for every other cause the screen recommends restoring, as before.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { LanguageProvider } from '../src/i18n'
import { en } from '../src/i18n/en'
import type { UnlockState } from '../src/hooks'
import { UnlockScreen } from '../src/screens/identity/UnlockScreen'

afterEach(cleanup)

const shown = (cause: 'newer' | 'earlier' | 'unknown' | 'damaged') => {
  render(
    <LanguageProvider lang="en">
      <UnlockScreen state={{ name: 'stateUnreadable', cause } as unknown as UnlockState} send={() => undefined} />
    </LanguageProvider>,
  )
  return {
    update: screen.queryByText(en.stateUnreadable.newerActions) !== null,
    restoreOrDelete: screen.queryByText(en.stateUnreadable.unlockActions) !== null,
    recover: screen.getByRole('button', { name: en.unlock.recoverLink }),
    remove: screen.getByRole('button', { name: en.unlock.deleteButton }),
  }
}

it('newer: the screen says to update and that the stock stays; restore and delete are both quiet actions', () => {
  const s = shown('newer')
  expect({ update: s.update, restoreOrDelete: s.restoreOrDelete }).toEqual({ update: true, restoreOrDelete: false })
  expect(s.recover.className).toBe(s.remove.className)
})

it.each(['earlier', 'unknown', 'damaged'] as const)('%s: the screen recommends restoring, the primary action', (cause) => {
  const s = shown(cause)
  expect({ update: s.update, restoreOrDelete: s.restoreOrDelete }).toEqual({ update: false, restoreOrDelete: true })
  expect(s.recover.className).not.toBe(s.remove.className)
})

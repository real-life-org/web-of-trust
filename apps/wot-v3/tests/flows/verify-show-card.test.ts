// The shown code leaves the card out only where the carrier is in reach (showCardFor), and the executor asks
// the port with that decision, read from the connectivity at the moment it shows.
import { describe, expect, it } from 'vitest'
import { showCardFor } from '../../src/flows/verify'
import { verifyExecutor } from '../../src/hooks/verify'
import { writableStore } from '../../src/port'
import type { AppPort, Connectivity } from '../../src/port'

describe('the card in the shown code', () => {
  it('only a connected carrier drops it; pending, offline, unreachable, none and not known keep it', () => {
    expect(showCardFor('ok')).toBe(false)
    for (const r of ['pending', 'offline', 'unreachable', 'none', undefined] as const) expect(showCardFor(r)).toBe(true)
  })

  it('the executor shows with the decision of the connectivity at that moment', async () => {
    const asked: unknown[] = []
    const base: Connectivity = { network: 'online', carrier: 'connected', queued: 0, open: 0, carriage: {}, lastReceiveAt: null, projection: 'current', clock: 'ok' }
    const connectivity = writableStore<Connectivity>(base)
    const port = {
      stores: { connectivity },
      trust: { showCard: (input: unknown) => (asked.push(input), { actId: 'x', done: Promise.resolve({ ok: true, value: { qr: 'Q', expiresAt: 1, card: null } }) }) },
    } as unknown as AppPort
    const run = verifyExecutor(port, { scanner: {} as never, clock: { now: () => 0 } as never }, { current: null })
    const cases = [
      [{ network: 'online', carrier: 'connected' }, false],
      [{ network: 'unknown', carrier: 'connected' }, false],
      // not confirmed: a connection opening, or none opened yet; the code keeps the card
      [{ network: 'online', carrier: 'connecting' }, true],
      [{ network: 'unknown', carrier: 'connecting' }, true],
      [{ network: 'online', carrier: 'idle' }, true],
      [{ network: 'offline', carrier: 'connected' }, true],
      [{ network: 'online', carrier: 'unreachable' }, true],
      [{ network: 'online', carrier: 'not-configured' }, true],
    ] as const
    for (const [c, card] of cases) {
      connectivity.set({ ...base, ...c })
      const r = await run({ id: 'ver.show', run: 1 } as never)
      expect(asked.at(-1), JSON.stringify(c)).toEqual({ card })
      // the result says whether the code went without the card
      expect(r).toMatchObject({ ok: true, value: { compact: !card } })
    }
  })
})

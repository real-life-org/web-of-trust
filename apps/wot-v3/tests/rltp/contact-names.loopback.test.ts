// @vitest-environment node
// The person's own name for a contact over the real adapter and the real library (lib 0.49 rename): set,
// shown first, cleared back to what the contact is called otherwise; a name the rule does not keep is
// refused before anything is stored; the act routes another app's party to the enactment.
import { describe, expect, it, vi } from 'vitest'
import type { ContactId, Loadable, ReadStore } from '../../src/port'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, memoryCarrier } from '../../harness/loopback'
import { ACTS } from '../../src/adapters/rltp/acts'

const T0 = Date.parse('2026-12-19T10:00:00+01:00')
const value = <T>(s: ReadStore<Loadable<T>>): T => {
  const v = s.get()
  if (v.status !== 'ready') throw new Error(`store ${v.status}`)
  return v.value
}

async function met() {
  const carrier = memoryCarrier()
  const clock = virtualClock(T0, 'Europe/Berlin')
  const A = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 71 })
  const B = await loopbackDevice({ carrier, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 73 })
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      clock.advance(1000)
      await carrier.settled()
      await A.port.session()?.idle()
      await B.port.session()?.idle()
    }
  }
  const shown = await B.port.trust.showCard().done
  if (!shown.ok) throw new Error('show')
  await A.port.trust.confirmCard(shown.value.qr).done
  await settle()
  const bea = value(A.port.stores.contacts).find((c) => c.name === 'Bea')
  if (!bea) throw new Error('no Bea at A')
  return { A, B, settle, beaId: bea.id as ContactId }
}

describe('the own name for a contact (loopback)', () => {
  it('set, shown first everywhere, cleared back to the name the contact stated; nothing reaches the other phone', async () => {
    const { A, B, settle, beaId } = await met()
    expect(value(A.port.stores.contact(beaId))?.ownName).toBeNull()
    expect((await A.port.trust.renameContact(beaId, '  Mama ').done).ok).toBe(true)
    await settle()
    expect(value(A.port.stores.contact(beaId))).toMatchObject({ name: 'Mama', ownName: 'Mama' })
    expect(value(A.port.stores.contacts).find((c) => c.id === beaId)?.name).toBe('Mama')
    // the other phone still calls Al by his own name
    expect(value(B.port.stores.contacts).map((c) => c.name)).toContain('Al')
    expect((await A.port.trust.renameContact(beaId, null).done).ok).toBe(true)
    await settle()
    expect(value(A.port.stores.contact(beaId))).toMatchObject({ name: 'Bea', ownName: null })
  })

  it('blocked: the own name stays first, and cleared while blocked the name booked before the block shows, not the cleared one', async () => {
    const { A, settle, beaId } = await met()
    expect((await A.port.trust.renameContact(beaId, 'Mama').done).ok).toBe(true)
    await settle()
    expect((await A.port.trust.block({ kind: 'contact', contactId: beaId }).done).ok).toBe(true)
    await settle()
    expect(value(A.port.stores.contact(beaId))).toMatchObject({ name: 'Mama', blocked: true })
    expect((await A.port.trust.renameContact(beaId, null).done).ok).toBe(true)
    await settle()
    expect(value(A.port.stores.contact(beaId))).toMatchObject({ name: 'Bea', ownName: null, blocked: true })
    expect(value(A.port.stores.contacts).find((c) => c.id === beaId)?.name).toBe('Bea')
  })

  it('a name the rule does not keep: the port says so before the act, and the act refuses it as name-invalid', async () => {
    const { A, beaId } = await met()
    for (const bad of ['', '   ', 'x'.repeat(65), '؜', 'a‮b']) expect(A.port.trust.contactName(bad)).toBeNull()
    expect(A.port.trust.contactName(' Kim ')).toBe('Kim')
    const r = await A.port.trust.renameContact(beaId, '؜').done
    expect(r).toMatchObject({ ok: false, error: { kind: 'refused', code: 'name-invalid' } })
    expect(value(A.port.stores.contact(beaId))?.ownName).toBeNull()
  })

  it("the act names another app's party through its enactment, a contact through the contact", async () => {
    const holder = { rename: vi.fn(async () => ({ ok: true })), sharedConnectRename: vi.fn(async () => ({ ok: true })) }
    const o = { when: T0, actId: 'a1' }
    await ACTS.renameContact!.run(holder as never, { contactId: 'connect:e-7', name: 'Kim' }, o as never, undefined as never)
    await ACTS.renameContact!.run(holder as never, { contactId: 'c-bea', name: null }, o as never, undefined as never)
    expect(holder.sharedConnectRename).toHaveBeenCalledWith('e-7', 'Kim', o)
    expect(holder.rename).toHaveBeenCalledWith('c-bea', null, o)
  })
})

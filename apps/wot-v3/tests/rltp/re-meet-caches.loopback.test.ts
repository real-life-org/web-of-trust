// @vitest-environment node
// What the app keeps per contact for the encounter-scan card, once the library joined two contacts of one
// person (Trust 6a.4): the counter-step window and the sent card are the entry's from then on, and a
// chaining is no meeting (the first meeting stays the first).
import { describe, expect, it } from 'vitest'
import type { ContactId } from '../../src/port'
import { secret } from '../../src/port'
import { memoryCarrier } from '../../src/adapters/rltp'
import { EMPTY_ENCOUNTERS, sentCardOf } from '../../src/adapters/rltp/app-data'
import { applyEncounterEvents } from '../../src/adapters/rltp/ingest'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PASSPHRASE, LOOPBACK_PHRASES, loopbackDevice, type LoopbackDevice } from '../../harness/loopback'
import { contactsOf, detailOf, meetAgain, onlyContact, value, world } from './re-meet.world'

async function reopen(d: LoopbackDevice) {
  await d.port.runtime.lock('user')
  expect((await d.port.runtime.unlock.passphrase(secret(LOOPBACK_PASSPHRASE))).ok).toBe(true)
  expect((await d.port.runtime.unlock.open()).ok).toBe(true)
}

describe('the encounter caches of a joined contact are its entry’s', () => {
  for (const shower of ['Bea', 'Al'] as const) {
  it(`two cards of ${shower} a minute apart, both confirmations declined, chained: the second window stays offered until it ends`, async () => {
    const carrier = memoryCarrier()
    const clock = virtualClock(Date.now(), 'UTC')
    const P = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 81 })
    const Q = await loopbackDevice({ carrier, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 83 })
    // B shows its cards, A scans them; the confirmations and the counter-step are B's
    const [A, B] = shower === 'Bea' ? [P, Q] : [Q, P]
    const settle = async () => {
      for (let i = 0; i < 8; i++) {
        clock.advance(2000)
        await carrier.settled()
        await A.port.session()?.idle()
        await B.port.session()?.idle()
      }
    }
    /** the carrier's turns without device time: what is sent arrives, no duty comes due (no chaining yet) */
    const deliver = async () => {
      for (let i = 0; i < 8; i++) {
        await carrier.settled()
        await A.port.session()?.idle()
        await B.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    /** a card of B scanned by A, the confirmation at B declined before any device time passes */
    const scanDeclined = async (): Promise<number> => {
      const shown = await B.port.trust.showCard().done
      if (!shown.ok) throw new Error('show')
      expect((await A.port.trust.confirmCard(shown.value.qr).done).ok).toBe(true)
      await deliver()
      const open = value(B.port.stores.decisions).find((d) => d.kind === 'encounter-confirm' && d.state === 'open')
      if (!open || open.expiresAt === null) throw new Error('no confirmation at B')
      expect((await B.port.trust.decide(open.id, 'decline').done).ok).toBe(true)
      await deliver()
      return open.expiresAt
    }
    const end1 = await scanDeclined()
    for (let i = 0; i < 4; i++) await settle()
    clock.advance(60_000)
    const end2 = await scanDeclined()
    // the chaining, once device time passes
    for (let i = 0; i < 10; i++) await settle()
    const atB = value(B.port.stores.contacts)
    expect(atB).toHaveLength(1)
    expect(atB[0]!.aliases.length).toBeGreaterThan(0)
    expect(end2).toBeGreaterThan(end1)
    // past the first window, inside the second
    // (both confirmations are declined, so no duty of the library comes due at a window's end: the
    // availability is read from a fresh opening each time)
    clock.advance(end1 + 1000 - clock.now())
    await reopen(B)
    await settle()
    expect(clock.now()).toBeLessThan(end2)
    const offered = value(B.port.stores.contact(atB[0]!.id))?.actions.counterVerify
    // and past the second window it is known closed (not unknown, which would offer it on the edge alone)
    clock.advance(end2 + 1000 - clock.now())
    await reopen(B)
    await settle()
    const after = value(B.port.stores.contact(atB[0]!.id))?.actions.counterVerify
    expect({ offered, after }).toEqual({ offered: { ok: true }, after: { ok: false, reason: 'window-closed' } })
  }, 120_000)
  }

  it('two cards a minute apart, the first confirmation left open, the second declined, chained: the later window holds, not the open request’s earlier end', async () => {
    const carrier = memoryCarrier()
    const clock = virtualClock(Date.now(), 'UTC')
    const A = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 81 })
    const B = await loopbackDevice({ carrier, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 83 })
    const settle = async () => {
      for (let i = 0; i < 8; i++) {
        clock.advance(2000)
        await carrier.settled()
        await A.port.session()?.idle()
        await B.port.session()?.idle()
      }
    }
    const deliver = async () => {
      for (let i = 0; i < 8; i++) {
        await carrier.settled()
        await A.port.session()?.idle()
        await B.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    /** a card of B scanned by A; the confirmation at B: its id and its end */
    const scan = async (seen: ReadonlySet<string>) => {
      const shown = await B.port.trust.showCard().done
      if (!shown.ok) throw new Error('show')
      expect((await A.port.trust.confirmCard(shown.value.qr).done).ok).toBe(true)
      await deliver()
      const open = value(B.port.stores.decisions).find((d) => d.kind === 'encounter-confirm' && d.state === 'open' && !seen.has(d.id))
      if (!open || open.expiresAt === null) throw new Error('no confirmation at B')
      return { id: open.id, end: open.expiresAt }
    }
    const one = await scan(new Set())
    for (let i = 0; i < 4; i++) await settle()
    clock.advance(60_000)
    const two = await scan(new Set([one.id]))
    expect((await B.port.trust.decide(two.id, 'decline').done).ok).toBe(true)
    await deliver()
    for (let i = 0; i < 10; i++) await settle()
    const atB = value(B.port.stores.contacts)
    expect(atB).toHaveLength(1)
    expect(atB[0]!.aliases.length).toBeGreaterThan(0)
    expect(two.end).toBeGreaterThan(one.end)
    // between the two ends, from a fresh opening: the later window is the person's
    clock.advance(one.end + 1000 - clock.now())
    await reopen(B)
    await settle()
    expect(clock.now()).toBeLessThan(two.end)
    expect(value(B.port.stores.contact(atB[0]!.id))?.actions.counterVerify).toEqual({ ok: true })
  }, 120_000)

  it('three cards scanned a minute apart, none confirmed, joined: every id of the person gives the sent card of the third meeting', async () => {
    const w = await world('B')
    const cards: string[] = []
    const ids: ContactId[] = []
    for (let i = 0; i < 3; i++) {
      const shown = await w.B.port.trust.showCard().done
      if (!shown.ok) throw new Error('show')
      const scanned = await w.A.port.trust.confirmCard(shown.value.qr).done
      if (!scanned.ok || !scanned.value.contactId) throw new Error('scan')
      await w.settle()
      const sent = await w.A.port.trust.sentCardFor(scanned.value.contactId)
      if (!sent.ok) throw new Error('sent')
      ids.push(scanned.value.contactId)
      cards.push(sent.value.qr)
      await w.pass(60_000)
    }
    expect(new Set(cards).size).toBe(3)
    await w.pass(4 * 60_000)
    expect(contactsOf(w.A)).toHaveLength(1)
    expect(contactsOf(w.A)[0]!.aliases).toHaveLength(2)
    for (const id of ids) {
      const sent = await w.A.port.trust.sentCardFor(id)
      expect(sent.ok && sent.value.qr === cards[2], `asked under the id of meeting ${ids.indexOf(id) + 1}`).toBe(true)
    }
  }, 180_000)

  it('met in the ceremony, then again over a card and confirmed: no sent card is offered any more, under the alias or the known id', async () => {
    const w = await world('B')
    // first: A shows the ceremony's code, B reads it
    await meetAgain(w.B, w.A, w.settle)
    await w.pass(60_000)
    const known = onlyContact(w.A)
    // again: B shows its card, A scans it (A keeps its sent card for the way back), B confirms
    const shown = await w.B.port.trust.showCard().done
    if (!shown.ok) throw new Error('show')
    expect((await w.A.port.trust.confirmCard(shown.value.qr).done).ok).toBe(true)
    await w.settle()
    // chained before B confirms: A's fresh contact is an alias when the encounter becomes mutual
    await w.pass(3 * 60_000)
    expect(contactsOf(w.A).map((c) => c.id)).toEqual([known])
    const open = value(w.B.port.stores.decisions).find((d) => d.kind === 'encounter-confirm')
    if (open?.kind === 'encounter-confirm') expect((await w.B.port.trust.counterVerify(open.contactId).done).ok).toBe(true)
    await w.pass(60_000)
    const alias = contactsOf(w.A)[0]!.aliases[0] as ContactId
    expect(contactsOf(w.A)[0]?.verification).toBe('mutual')
    for (const id of [known, alias]) expect((await w.A.port.trust.sentCardFor(id)).ok, id === known ? 'known' : 'alias').toBe(false)
  }, 120_000)
})

describe('the first meeting stays the first', () => {
  it('two meetings in the connection ceremony: met at the first, last met at the second', async () => {
    const w = await world()
    await meetAgain(w.A, w.B, w.settle)
    const first = value(w.A.port.stores.connections)[0]?.closedAt
    await w.pass(10 * 60_000)
    await meetAgain(w.A, w.B, w.settle)
    await w.pass(3 * 60_000)
    const second = value(w.A.port.stores.connections).at(-1)?.closedAt
    const d = detailOf(w.A, onlyContact(w.A))
    expect(first).toBeTypeOf('number')
    expect(second).toBeGreaterThan(first!)
    expect({ metAt: d?.metAt, lastMetAt: d?.lastMetAt }).toEqual({ metAt: first, lastMetAt: second })
  }, 120_000)

  it('three meetings: still met at the first, last met at the third', async () => {
    const w = await world()
    const ends: number[] = []
    for (let i = 0; i < 3; i++) {
      await meetAgain(w.A, w.B, w.settle)
      ends.push(value(w.A.port.stores.connections).at(-1)?.closedAt as number)
      await w.pass(10 * 60_000)
    }
    for (const dev of [w.A, w.B]) {
      const d = detailOf(dev, onlyContact(dev))
      expect(d?.metAt, dev.id).toBe(value(dev.port.stores.connections)[0]?.closedAt)
      expect(d?.lastMetAt, dev.id).toBe(value(dev.port.stores.connections).at(-1)?.closedAt)
    }
    expect(ends[2]).toBeGreaterThan(ends[0]!)
  }, 180_000)
})

describe('the sent card of a person with several (sentCardOf)', () => {
  const met = (at: number) => ({ metAt: at, lastMetAt: at })
  const orders = (xs: readonly string[]): string[][] => (xs.length <= 1 ? [[...xs]] : xs.flatMap((x) => orders(xs.filter((y) => y !== x)).map((rest) => [x, ...rest])))

  it('three cards at one device time: the one scanned last, whatever id is asked first (review of #591)', () => {
    const cache = { ...EMPTY_ENCOUNTERS, sent: { a: { qr: 'card 1', seq: '8' }, b: { qr: 'card 2', seq: '9' }, c: { qr: 'card 3', seq: '10' } }, met: { a: met(5), b: met(5), c: met(5) } }
    for (const ids of orders(['a', 'b', 'c'])) expect(sentCardOf(cache, ids), ids.join()).toBe('card 3')
  })

  it('cards kept before their scan’s place was: by the time of their meeting; with equal times one answer for every id asked', () => {
    const apart = { ...EMPTY_ENCOUNTERS, sent: { a: { qr: 'card 1' }, b: { qr: 'card 2' }, c: { qr: 'card 3' } }, met: { a: met(1), b: met(3), c: met(2) } }
    for (const ids of orders(['a', 'b', 'c'])) expect(sentCardOf(apart, ids), ids.join()).toBe('card 2')
    const tied = { ...apart, met: { a: met(5), b: met(5), c: met(5) } }
    expect(new Set(orders(['a', 'b', 'c']).map((ids) => sentCardOf(tied, ids))).size).toBe(1)
  })

  it('a card with its scan’s place is later than one kept before; none held: none', () => {
    const mixed = { ...EMPTY_ENCOUNTERS, sent: { a: { qr: 'old' }, b: { qr: 'new', seq: '1' } }, met: { a: met(9), b: met(1) } }
    for (const ids of orders(['a', 'b'])) expect(sentCardOf(mixed, ids)).toBe('new')
    expect(sentCardOf(EMPTY_ENCOUNTERS, ['a', 'b'])).toBeNull()
  })
})

describe('the same scan processed again keeps its place (review of #591)', () => {
  const scan = (contactId: string, commitSeq: string) => ({ type: 'encounter.scanned', eventId: `ev-${contactId}`, commitSeq, contactId, card: { name: contactId } }) as never
  const cardOf = (cache: ReturnType<typeof applyEncounterEvents>, ids: string[]) => sentCardOf(cache, ids)

  it('A scanned, B scanned, A processed again: under every id still B’s card, also from the stored cache', () => {
    const a = scan('a', '11')
    const b = scan('b', '12')
    const first = applyEncounterEvents(EMPTY_ENCOUNTERS, [a], 100)
    const second = applyEncounterEvents(first, [b], 100)
    const cardB = cardOf(second, ['b'])
    expect(cardB).not.toBeNull()
    expect(cardOf(second, ['a', 'b'])).toBe(cardB)
    // the act's finish and the sync both process the event: once more, alone and together with B's
    for (const again of [applyEncounterEvents(second, [a], 200), applyEncounterEvents(second, [a, b, a], 200), applyEncounterEvents(applyEncounterEvents(second, [a], 200), [a], 300)]) {
      expect(again.sent).toEqual(second.sent)
      for (const ids of [['a', 'b'], ['b', 'a']]) expect(cardOf(again, ids), ids.join()).toBe(cardB)
      // as it is stored and read at the next opening
      const stored = JSON.parse(JSON.stringify({ ...EMPTY_ENCOUNTERS, sent: again.sent, met: again.met })) as typeof EMPTY_ENCOUNTERS
      expect(sentCardOf(stored, ['a', 'b'])).toBe(cardB)
    }
  })

  it('a commit number with more digits is later (9 before 10)', () => {
    const cache = applyEncounterEvents(applyEncounterEvents(EMPTY_ENCOUNTERS, [scan('a', '9')], 100), [scan('b', '10')], 100)
    for (const ids of [['a', 'b'], ['b', 'a']]) expect(sentCardOf(cache, ids)).toBe(cache.sent.b?.qr)
  })
})

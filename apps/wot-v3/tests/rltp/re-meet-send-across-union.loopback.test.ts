// @vitest-environment node
// A message sent on a later encounter's relationship after the counterpart united it with the first. Until
// a side recognises the counterpart, the second meeting is a relationship of its own, so a message for its
// fresh contact goes out on that relationship's line, a held one too once the contact can be written to. A
// counterpart that united the two relationships meanwhile keeps the later one's line as a carrier binding of
// the united relationship (`RelationshipView.bindings`, lib 0.52.0) and still fetches from it
// (carrier-mediator.ts `plan`): the message is received once, its acknowledgement goes back on the line it
// came on, and the sender's line shows `delivered`, also after the sender united too.
import { describe, expect, it, vi } from 'vitest'
import { secret, type ContactId, type MessageItem } from '../../src/port'
import { CARRIER_TICK_MS } from '../../src/adapters/rltp'
import { contactsOf, conversationOf, meetAgain, onlyContact, secondCeremony, world } from './re-meet.world'
import { heldViews } from './hold-holder-views'

vi.mock('@real-life/trust-protocol', async (orig) => (await import('./hold-holder-views')).withHeldViews(await orig()))

type Contact = { readonly id: string; readonly aliases: readonly string[]; readonly canMessage: boolean }
const recognitionFrom = (e: { readonly type: string }) => /\/continuity-mapping\//.test(e.type)
const isMessage = (e: { readonly type: string; readonly kind: string }) => e.kind === 'document' && /\/message\//.test(e.type)

/** A and B met once, then again over the back-code while offline; A's message to the fresh contact F waits
 *  (not-ready). Back online, B unites F's relationship with K's first (its recognition documents stay with B, so A
 *  cannot unite), and only then A's message goes out, on
 *  F's line, which B fetches as a binding of the united relationship. Then the recognition completes at A
 *  too. `atB`: the texts of the messages B shows */
async function strandedMessage(restartB = false, ackAcrossRestart = false) {
  heldViews.keepOut = null
  heldViews.beforeSend = null
  const a = heldViews.created
  let b = a + 1
  const w = await world()
  const real = (who: number) => (heldViews.real.get(who)!.contacts as () => Promise<readonly Contact[]>)()
  await meetAgain(w.A, w.B, w.settle)
  await w.pass(60_000)
  const known = onlyContact(w.A)
  w.online(false)
  await w.settle()
  await meetAgain(w.A, w.B, w.settle)
  const fresh = secondCeremony(w.A)?.contactId as ContactId
  expect(fresh).not.toBe(known)
  const sent = await w.A.port.trust.send(`c:${fresh}`, 'Held for now', 'd-held').done
  expect(sent).toMatchObject({ ok: false, error: { kind: 'refused', code: 'not-ready' } })
  // Held at the holders, not cut at some moment: B's recognition documents stay with B (A cannot unite yet),
  // and A's message stays with A until B has united F's relationship with K's and shows it
  let holdMessage = true
  // from the message on, B's acknowledgements stay with B: what it owes for it is still in its custody
  let holdAck = false
  heldViews.keepOut = (who, e) => (who === b && (recognitionFrom(e) || (holdAck && e.kind === 'ack'))) || (who === a && holdMessage && isMessage(e))
  const line = () => conversationOf(w.A, fresh)?.items.find((i): i is MessageItem => i.kind === 'message' && i.text === 'Held for now')
  try {
    w.online(true)
    const chainedAtB = () => contactsOf(w.B).length === 1 && contactsOf(w.B)[0]!.aliases.length === 1
    for (let i = 0; i < 36 && !chainedAtB(); i++) await w.pass(CARRIER_TICK_MS)
    expect(chainedAtB()).toBe(true)
    // at A, F stands on its own and can be written to; its held message was taken by the library
    const atA = await real(a)
    expect(atA.find((c) => c.id === fresh)).toMatchObject({ aliases: [], canMessage: true })
    expect(heldViews.sends.filter((x) => x.who === a && x.ok)).toHaveLength(1)
    const messagesHanded = () => (heldViews.handed.get(a) ?? []).filter((type) => isMessage({ type, kind: 'document' })).length
    expect(messagesHanded()).toBe(0)
    // B's app is closed and opened again: its next opening builds the united relationship's lines from the
    // holder's view and the ack states it stored, the later one among them
    if (restartB) {
      await w.B.port.runtime.lock('user')
      expect((await w.B.port.runtime.unlock.passphrase(secret('harness passphrase'))).ok).toBe(true)
      expect((await w.B.port.runtime.unlock.open()).ok).toBe(true)
      // the opening made a holder of its own: the hold on B's recognition documents follows it
      expect(heldViews.created).toBe(b + 2)
      b = heldViews.created - 1
      await w.settle()
      expect(chainedAtB()).toBe(true)
    }
    // now A's message goes out, on F's relationship, the only one A knows for F
    holdAck = ackAcrossRestart
    holdMessage = false
    // taken by the carrier: deposited at the mediator for B's side of F's line
    const out = () => ['accepted', 'delivered'].includes(line()?.delivery?.phase ?? '')
    for (let i = 0; i < 12 && !out(); i++) await w.pass(CARRIER_TICK_MS)
    expect(out()).toBe(true)
    expect(messagesHanded()).toBe(1)
    if (ackAcrossRestart) {
      // B took the message on the later line and owes its acknowledgement: the entry names that line, the
      // binding of the united relationship that no longer sends, and still does in the opening after B's
      // app was closed (the line is kept with what is owed, not in the carrier)
      type Line = { domain: string; carrierNonce: { nonce: string }; sends: boolean }
      const owed = async () => {
        const h = heldViews.real.get(b)!
        const lines = ((await (h.contacts as () => Promise<{ relationships: { bindings: Line[] }[] }[]>)()).flatMap((c) => c.relationships.flatMap((r) => r.bindings)))
        const later = lines.find((l) => !l.sends)!
        const view = (await (h.pendingTransport as (when: number) => Promise<{ entries: { kind: string; via?: unknown }[] }>)(w.clock.now()))
        return { vias: view.entries.filter((e) => e.kind === 'ack').map((e) => e.via), later: { domain: later.domain, nonce: later.carrierNonce.nonce }, lines: lines.length }
      }
      const named = (o: Awaited<ReturnType<typeof owed>>) => o.vias.filter((v) => JSON.stringify(v) === JSON.stringify(o.later)).length
      for (let i = 0; i < 12 && named(await owed()) === 0; i++) await w.pass(CARRIER_TICK_MS)
      const before = await owed()
      // one acknowledgement is owed, the message's, on the later line
      expect({ lines: before.lines, vias: before.vias }).toEqual({ lines: 2, vias: [before.later] })
      expect(line()?.delivery?.phase).toBe('accepted')
      await w.B.port.runtime.lock('user')
      expect((await w.B.port.runtime.unlock.passphrase(secret('harness passphrase'))).ok).toBe(true)
      expect((await w.B.port.runtime.unlock.open()).ok).toBe(true)
      b = heldViews.created - 1
      await w.settle()
      expect(await owed()).toEqual(before)
      expect(line()?.delivery?.phase).toBe('accepted')
      holdAck = false
    }
  } finally {
    heldViews.keepOut = null
    heldViews.beforeSend = null
  }
  // the recognition completes at A too
  await w.settle()
  await w.pass(3 * 60_000)
  expect(contactsOf(w.A).map((c) => [c.id, c.aliases])).toEqual([[known, [fresh]]])
  const atB = () => conversationOf(w.B, onlyContact(w.B))?.items.filter((i): i is MessageItem => i.kind === 'message').map((i) => i.text) ?? []
  return { w, known, fresh, line, atB }
}

describe('a message sent on the later relationship after the counterpart united it', () => {
  it.each([
    ['', false, false],
    [', also by an opening of the counterpart’s app that began after it united', true, false],
    [', also where the counterpart’s app was closed while it still owed the acknowledgement: the entry names the later line before and after', false, true],
  ])('is received once and shows delivered at the sender, under the person once the sender united too%s', async (_, restartB, ackAcrossRestart) => {
    const { w, known, line, atB } = await strandedMessage(restartB, ackAcrossRestart)
    await w.settle()
    await w.pass(60_000)
    expect(atB().filter((t) => t === 'Held for now')).toEqual(['Held for now'])
    // the line under the entry once A united (the conversation of the person)
    const lines = (conversationOf(w.A, known)?.items ?? []).filter((i): i is MessageItem => i.kind === 'message' && i.text === 'Held for now').map((i) => i.delivery?.phase)
    expect(lines).toEqual(['delivered'])
    expect(line()?.delivery?.phase ?? 'delivered').toBe('delivered')
    // nothing comes again: a day of the carrier's ticks later B still shows it once
    w.clock.advance(24 * 3_600_000)
    await w.settle()
    await w.pass(2 * CARRIER_TICK_MS)
    expect(atB().filter((t) => t === 'Held for now')).toEqual(['Held for now'])
  }, 300_000)
})

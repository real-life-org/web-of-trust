// @vitest-environment node
// A message sent on a later encounter's relationship after the counterpart chained it (RLTP-VTI-1230). Before
// the recognition (Trust 6a.4) the second meeting is a relationship of its own (RLTP-TRU-6820), so a message
// for its fresh contact goes out over it, a held one too once the contact can be written to. A counterpart
// that chained the two relationships has closed the later one's carrier instance (carrier-mediator.ts `plan`)
// and collects nothing deposited for it: the message is not received. The sender's line stays `accepted`
// until the holder's give-up horizon (Delivery §6.1, the library's retry horizon), then shows `failed`, which
// the conversation offers to send again as a new message; sent again in the joined conversation, it travels
// on the chain's relationship and arrives.
import { describe, expect, it, vi } from 'vitest'
import type { ContactId, MessageItem } from '../../src/port'
import { CARRIER_TICK_MS } from '../../src/adapters/rltp'
import { RETRY_HORIZON_MS } from '../../src/adapters/rltp/journal'
import { contactsOf, conversationOf, meetAgain, onlyContact, secondCeremony, world } from './re-meet.world'
import { heldViews } from './hold-holder-views'

vi.mock('@real-life/trust-protocol', async (orig) => (await import('./hold-holder-views')).withHeldViews(await orig()))

type Contact = { readonly id: string; readonly aliases: readonly string[]; readonly canMessage: boolean }
const recognitionFrom = (e: { readonly type: string }) => /\/continuity-mapping\//.test(e.type)
const isMessage = (e: { readonly type: string; readonly kind: string }) => e.kind === 'document' && /\/message\//.test(e.type)

/** A and B met once, then again over the back-code while offline; A's message to the fresh contact F waits
 *  (not-ready). Back online, B chains F's relationship into K's first (B's continuity mapping stays with B, so
 *  A cannot chain), and only then A's message goes out, on F's relationship, which B no longer collects. Then
 *  the recognition completes at A too. `sentAt`: the device time the library took the send; `atB`: the texts
 *  of the messages B shows */
async function strandedMessage() {
  heldViews.keepOut = null
  heldViews.beforeSend = null
  const a = heldViews.created
  const b = a + 1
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
  let sentAt: number | null = null
  heldViews.beforeSend = (who) => {
    if (who === a) sentAt ??= w.clock.now()
  }
  // Held at the holders, not cut at some moment: B's continuity mapping stays with B (A cannot chain), and
  // A's message stays with A until B has chained F's relationship into K's and shows it
  let holdMessage = true
  heldViews.keepOut = (who, e) => (who === b && recognitionFrom(e)) || (who === a && holdMessage && isMessage(e))
  const line = () => conversationOf(w.A, fresh)?.items.find((i): i is MessageItem => i.kind === 'message' && i.text === 'Held for now')
  try {
    w.online(true)
    const chainedAtB = () => contactsOf(w.B).length === 1 && contactsOf(w.B)[0]!.aliases.length === 1
    for (let i = 0; i < 36 && !chainedAtB(); i++) await w.pass(CARRIER_TICK_MS)
    expect(chainedAtB()).toBe(true)
    // A has not chained: F stands on its own and can be written to; its held message was taken by the library
    const atA = await real(a)
    expect(atA.find((c) => c.id === fresh)).toMatchObject({ aliases: [], canMessage: true })
    expect(heldViews.sends.filter((x) => x.who === a && x.ok)).toHaveLength(1)
    const messagesHanded = () => (heldViews.handed.get(a) ?? []).filter((type) => isMessage({ type, kind: 'document' })).length
    expect(messagesHanded()).toBe(0)
    // now A's message goes out, on F's relationship, the only one A knows for F
    holdMessage = false
    // taken by the carrier: deposited at the mediator for B's side of F's relationship
    const out = () => ['accepted', 'delivered'].includes(line()?.delivery?.phase ?? '')
    for (let i = 0; i < 12 && !out(); i++) await w.pass(CARRIER_TICK_MS)
    expect(out()).toBe(true)
    expect(messagesHanded()).toBe(1)
  } finally {
    heldViews.keepOut = null
    heldViews.beforeSend = null
  }
  // the recognition completes at A too
  await w.settle()
  await w.pass(3 * 60_000)
  expect(contactsOf(w.A).map((c) => [c.id, c.aliases])).toEqual([[known, [fresh]]])
  expect(sentAt).not.toBeNull()
  const atB = () => conversationOf(w.B, onlyContact(w.B))?.items.filter((i): i is MessageItem => i.kind === 'message').map((i) => i.text) ?? []
  return { w, known, fresh, sentAt: sentAt as unknown as number, line, atB }
}

const HOUR = 3_600_000
/** the library's give-up horizon for an own document: its default (`ENGINE_DEFAULTS.horizonMs`, 7 days); the
 *  app passes no `retry` policy, its journal assumes the same (`RETRY_HORIZON_MS`, journal.ts) */
const HORIZON_MS = RETRY_HORIZON_MS

describe('a message sent on the later relationship after the counterpart chained it (RLTP-VTI-1230)', () => {
  it('is not received; the line stays accepted until the give-up horizon, then fails visibly, and the text sent again arrives once', async () => {
    const { w, known, sentAt, line, atB } = await strandedMessage()
    // the line under the entry once A chained (the conversation of the person)
    const shown = () => conversationOf(w.A, known)?.items.find((i): i is MessageItem => i.kind === 'message' && i.text === 'Held for now')?.delivery ?? line()?.delivery
    const phases: [number, string][] = []
    const note = () => {
      const d = shown()
      const p = d ? `${d.phase}${'reason' in d && d.reason ? `/${d.reason}` : ''}${'held' in d && d.held ? '/held' : ''}` : 'none'
      if (phases.at(-1)?.[1] !== p) phases.push([Math.round((w.clock.now() - sentAt) / HOUR), p])
    }
    note()
    // device time in steps of six hours, each with the carrier's ticks and the phones' rest, a day past the horizon
    while (w.clock.now() < sentAt + HORIZON_MS + 24 * HOUR) {
      w.clock.advance(6 * HOUR - 2 * CARRIER_TICK_MS)
      await w.settle()
      await w.pass(2 * CARRIER_TICK_MS)
      note()
    }
    // B never received it
    expect(atB()).not.toContain('Held for now')
    // a failure the person sees and can act on ("send again as a new message", ConversationScreen)
    expect({ end: shown()?.phase, phases }).toMatchObject({ end: expect.stringMatching(/^(failed|expired)$/) })
    // accepted until the horizon, failed from the step that crossed it (steps of six hours)
    const failedAt = phases.find(([, p]) => /^(failed|expired)/.test(p))![0]
    expect({ phases, failedAt }).toMatchObject({ phases: [[0, 'accepted'], [failedAt, expect.stringMatching(/^(failed|expired)/)]] })
    expect(failedAt * HOUR).toBeGreaterThanOrEqual(HORIZON_MS)
    expect(failedAt * HOUR).toBeLessThanOrEqual(HORIZON_MS + 6 * HOUR)
    // "send again": the composer's resend is a new send in the person's conversation (a new draft key)
    expect((await w.A.port.trust.send(`c:${known}`, 'Held for now', 'd-again').done).ok).toBe(true)
    await w.settle()
    await w.pass(60_000)
    expect(atB().filter((t) => t === 'Held for now')).toEqual(['Held for now'])
    const lines = (conversationOf(w.A, known)?.items ?? []).filter((i): i is MessageItem => i.kind === 'message' && i.text === 'Held for now').map((i) => i.delivery?.phase)
    expect(lines.sort()).toEqual(['delivered', 'failed'])
  }, 300_000)
})

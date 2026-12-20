// @vitest-environment node
// The commands on a person met again (Trust 6a.4, 2140): once the library chained the second meeting's
// fresh contact into the known one, the fresh id is an alias of the known entry. Every command that takes a
// contact id acts on the entry, whatever id it was given: commands on one person run in one order and two
// equal gestures are one act; a message held under the
// alias goes out once the entry can be written to; trust is not given to a blocked person.
import { describe, expect, it, vi } from 'vitest'
import type { ContactId, IntentHandle, MessageItem } from '../../src/port'
import { CARRIER_TICK_MS } from '../../src/adapters/rltp'
import type { LoopbackDevice } from '../../harness/loopback'
import { contactsOf, conversationOf, detailOf, metTwice, secondCeremony, world, meetAgain, onlyContact } from './re-meet.world'
import { heldViews } from './hold-holder-views'

vi.mock('@real-life/trust-protocol', async (orig) => (await import('./hold-holder-views')).withHeldViews(await orig()))

type Gesture = 'block' | 'unblock'
const act = (d: LoopbackDevice, g: Gesture, id: ContactId): IntentHandle<void> => d.port.trust[g]({ kind: 'contact', contactId: id })
const blocked = (d: LoopbackDevice, id: ContactId) => detailOf(d, id)?.blocked

/** holds the first ordered gesture of `d` at its dedupe read (before anything of it is journaled) */
function holdFirst(d: LoopbackDevice) {
  let release: () => void = () => undefined
  const gate = new Promise<void>((r) => (release = r))
  let first: string | null = null
  d.faults.probe = async (p, actId) => {
    if (p !== 'dedupe:before') return
    first ??= actId
    if (actId === first) await gate
  }
  return {
    held: () => first !== null,
    release: () => {
      release()
      d.faults.probe = null
    },
  }
}
const turns = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 0))
  if (!ok()) throw new Error('never held')
}

/** a world where the two met twice and the second meeting is chained: A's known contact and its alias */
async function chained() {
  const { w, known } = await metTwice({ first: 'shared-connect', second: 'carrier', scanner: 'A' })
  const alias = contactsOf(w.A)[0]?.aliases[0] as ContactId | undefined
  if (!alias) throw new Error('no alias at A')
  return { w, known: known.bAtA, alias }
}

describe('commands on one person under its alias and its known id run in one order (contact order)', () => {
  const pairs: Array<[Gesture, Gesture]> = [
    ['unblock', 'block'],
    ['block', 'unblock'],
  ]
  for (const [g1, g2] of pairs) {
    for (const f1 of ['alias', 'known'] as const) {
      for (const f2 of ['alias', 'known'] as const) {
        it(`chained before: ${g1}(${f1}) held before its journal, ${g2}(${f2}) taken after it: the last gesture taken holds`, async () => {
          const { w, known, alias } = await chained()
          const id = (f: 'alias' | 'known') => (f === 'alias' ? alias : known)
          if (g1 === 'unblock') {
            expect((await act(w.A, 'block', known).done).ok).toBe(true)
            await w.settle()
          }
          const hold = holdFirst(w.A)
          const h1 = act(w.A, g1, id(f1))
          await turns(hold.held)
          const h2 = act(w.A, g2, id(f2))
          hold.release()
          await Promise.all([h1.done, h2.done])
          await w.settle()
          await w.pass(4 * CARRIER_TICK_MS)
          expect(blocked(w.A, known), `${g1}(${f1}) then ${g2}(${f2})`).toBe(g2 === 'block')
        }, 120_000)
      }
    }
  }

  it('two blocks of the same person at once, under the alias and the known id, are one act', async () => {
    const { w, known, alias } = await chained()
    const h1 = act(w.A, 'block', alias)
    const h2 = act(w.A, 'block', known)
    expect(h2.actId).toBe(h1.actId)
    await Promise.all([h1.done, h2.done])
    await w.settle()
    expect(blocked(w.A, known)).toBe(true)
  }, 120_000)
})

describe('a gesture after the chaining is the person’s own, never joined to an older one taken for the fresh contact (review: CodeRabbit)', () => {
  it('block(known), block(fresh), unblock(known) pending; the chaining; block(known): a new gesture, not the older block under the fresh id; the person ends blocked', async () => {
    const { w } = await metTwice({ first: 'shared-connect', second: 'carrier', scanner: 'A' }, 0)
    const fresh = secondCeremony(w.A)?.contactId as ContactId
    const known = contactsOf(w.A).map((c) => c.id).find((id) => id !== fresh) as ContactId
    // every ordered gesture of A held at its dedupe read until released
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    let reached = 0
    w.A.faults.probe = async (p) => {
      if (p !== 'dedupe:before') return
      reached++
      await gate
    }
    const h1 = act(w.A, 'block', known)
    const h2 = act(w.A, 'block', fresh)
    const h3 = act(w.A, 'unblock', known)
    await turns(() => reached >= 2)
    await w.passHeld(3 * 60_000)
    expect(contactsOf(w.A).map((c) => c.id)).toEqual([known])
    const h4 = act(w.A, 'block', known)
    expect(h4.actId).not.toBe(h2.actId)
    release()
    w.A.faults.probe = null
    await Promise.all([h1.done, h2.done, h3.done, h4.done])
    await w.settle()
    await w.pass(4 * CARRIER_TICK_MS)
    expect(blocked(w.A, known)).toBe(true)
  }, 120_000)
})

describe('a message sent again under the known id while its send under the fresh id runs (review: CodeRabbit)', () => {
  it('the same draft and text join the running send, not refused; it arrives once', async () => {
    const { w } = await metTwice({ first: 'shared-connect', second: 'carrier', scanner: 'A' }, 0)
    const fresh = secondCeremony(w.A)?.contactId as ContactId
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    let held = false
    w.A.faults.hold = async (p) => {
      if (p !== 'act:before' || held) return
      held = true
      await gate
    }
    const h1 = w.A.port.trust.send(`c:${fresh}`, 'Once', 'd-once')
    await turns(() => held)
    await w.passHeld(3 * 60_000)
    const known = onlyContact(w.A)
    expect(known).not.toBe(fresh)
    const h2 = w.A.port.trust.send(`c:${known}`, 'Once', 'd-once')
    expect(h2.actId).toBe(h1.actId)
    release()
    w.A.faults.hold = null
    expect((await h1.done).ok).toBe(true)
    expect((await h2.done).ok).toBe(true)
    await w.settle()
    await w.pass(2 * CARRIER_TICK_MS)
    const atB = conversationOf(w.B, onlyContact(w.B))?.items.filter((i): i is MessageItem => i.kind === 'message').map((i) => i.text)
    expect(atB?.filter((t) => t === 'Once')).toEqual(['Once'])
  }, 120_000)
})

describe('nothing is sent to a blocked person, under any id (review: CodeRabbit)', () => {
  it('blocked: a send under the known id and under the alias is refused and not kept; nothing goes out when the block is lifted', async () => {
    const { w, known, alias } = await chained()
    expect((await act(w.A, 'block', known).done).ok).toBe(true)
    await w.settle()
    for (const [id, draft] of [[known, 'd-known'], [alias, 'd-alias']] as const) {
      const h = w.A.port.trust.send(`c:${id}`, 'Not for you', draft)
      expect(await h.done, id === known ? 'known id' : 'alias').toMatchObject({ ok: false, error: { kind: 'refused', code: 'contact-blocked' } })
    }
    await w.settle()
    await w.pass(4 * CARRIER_TICK_MS)
    expect(w.A.port.stores.intents.get().filter((i) => i.command === 'send')).toEqual([])
    const notForYou = (d: LoopbackDevice, id: ContactId) => (conversationOf(d, id)?.items ?? []).filter((i): i is MessageItem => i.kind === 'message' && i.text === 'Not for you')
    // nothing is kept either: no held message that would go out once the block is lifted
    for (const id of [known, alias]) expect(notForYou(w.A, id), id === known ? 'known id' : 'alias').toEqual([])
    expect((await act(w.A, 'unblock', known).done).ok).toBe(true)
    await w.settle()
    await w.pass(4 * CARRIER_TICK_MS)
    expect(notForYou(w.B, onlyContact(w.B))).toEqual([])
  }, 120_000)
})

describe('trust is not given to a blocked person, under any id', () => {
  it('blocked, then met again: giving trust under the known id and under the alias is refused, nothing given', async () => {
    const { w, known, alias } = await chained()
    expect((await act(w.A, 'block', known).done).ok).toBe(true)
    await w.settle()
    expect(detailOf(w.A, known)?.actions.giveTrust).toEqual({ ok: false, reason: 'blocked' })
    for (const id of [known, alias]) {
      const r = await w.A.port.trust.giveTrust(id).done
      expect(r, id === known ? 'known id' : 'alias').toMatchObject({ ok: false })
    }
    await w.settle()
    expect(detailOf(w.A, known)?.trust.given).toBe(false)
  }, 120_000)
})

describe('a held message over the alias', () => {
  it('a message held under the fresh id (no channel yet) goes out once the entry it joined can be written to', async () => {
    // the second meeting over the back-code, both offline: the scanner's fresh contact opens from the code
    heldViews.retakeViews = null
    heldViews.afterViews = null
    const a = heldViews.created
    const w = await world()
    await meetAgain(w.A, w.B, w.settle)
    await w.pass(60_000)
    const known = onlyContact(w.A)
    w.online(false)
    await w.settle()
    await meetAgain(w.A, w.B, w.settle)
    const fresh = secondCeremony(w.A)?.contactId as ContactId
    expect(fresh).not.toBe(known)
    const sent = await w.A.port.trust.send(`c:${fresh}`, 'Held for now', 'd-held').done
    const line = conversationOf(w.A, fresh)?.items.filter((i): i is MessageItem => i.kind === 'message').find((i) => i.text === 'Held for now')
    // reached only where the fresh contact cannot be written to yet: the line is held
    expect({ sent: sent.ok, delivery: line?.delivery }).toMatchObject({ delivery: { phase: 'held', reason: 'not-ready' } })
    // The path this case is about: the held message goes out once the entry the fresh contact is joined into
    // can be written to, so it travels on the entry's relationship. The recognition (Trust 6a) makes the fresh
    // contact writable on its own first (B's continuity probe is a document of it) and joins it a moment
    // later; a sync of A that read the state in between would send the message on the fresh relationship,
    // which B may have closed already (RLTP-VTI-1230, re-meet-send-across-chaining.loopback.test.ts). Such a
    // snapshot is dropped: the sync waits for the join and reads again
    const alone = (v: { contacts(): readonly { readonly id: string; readonly canMessage: boolean }[] }) => v.contacts().some((c) => c.id === fresh && c.canMessage)
    let join!: () => void
    const joinedAtA = new Promise<void>((r) => (join = r))
    let aloneWritable = 0
    heldViews.retakeViews = async (who, v) => {
      if (who !== a || !alone(v)) return false
      await joinedAtA
      return true
    }
    heldViews.afterViews = (who, v) => {
      if (who === a && alone(v)) aloneWritable++
    }
    const holderJoined = async () => ((await (heldViews.real.get(a)!.contacts as () => Promise<readonly { id: string; aliases: readonly string[] }[]>)()).some((c) => c.id === known && c.aliases.includes(fresh)))
    try {
      w.online(true)
      // device time for the carrier and B while a sync of A may wait for the join (A's rest waits for it)
      for (let i = 0; i < 36 && !(await holderJoined()); i++) await w.passHeld(CARRIER_TICK_MS)
      expect(await holderJoined()).toBe(true)
      join()
      await w.settle()
      await w.pass(3 * 60_000)
    } finally {
      join()
      heldViews.retakeViews = null
      heldViews.afterViews = null
    }
    expect(aloneWritable).toBe(0)
    expect(contactsOf(w.A).map((c) => c.id)).toEqual([known])
    const atB = conversationOf(w.B, onlyContact(w.B))?.items.filter((i): i is MessageItem => i.kind === 'message').map((i) => i.text)
    expect(atB).toContain('Held for now')
  }, 120_000)
})

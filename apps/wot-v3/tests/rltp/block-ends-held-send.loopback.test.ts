// @vitest-environment node
// A block ends the wait of a held message (Message Tasks 5.1, 6): a message the app holds unsent because the
// relationship is not ready yet is never sent on its own once its contact was blocked, also not after the
// unblock, whenever the block falls. It stays in the conversation as held because of the block. The rule
// holds for the blocked person alone, under every id it has.
import { describe, expect, it, vi } from 'vitest'
import type { ContactId, Conversation, ConversationItem, Loadable, MessageItem, ReadStore } from '../../src/port'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, memoryCarrier, type LoopbackDevice } from '../../harness/loopback'
import { conversationOf, contactsOf, meetAgain, onlyContact, secondCeremony, world as twoMeetings } from './re-meet.world'

/** a hold point in A's sync: armed by a contacts() read that shows a contact who can be written to, it holds
 *  the next profile() read (the sync's fence) after its value is read, so a commit there is not in the sync */
const fence = vi.hoisted(() => ({
  holder: null as null | Record<string, unknown>,
  armed: false,
  hold: null as null | Promise<void>,
  reached: false,
  /** the holder's own contacts(), unwrapped */
  real: null as null | (() => Promise<readonly { readonly blocked: boolean; readonly canMessage: boolean }[]>),
}))

vi.mock('@real-life/trust-protocol', async (orig) => {
  const real = (await orig()) as { createHolder: (...a: never[]) => Promise<unknown> }
  return {
    ...real,
    createHolder: async (...args: never[]) => {
      const h = (await real.createHolder(...args)) as Record<string, unknown>
      const contacts = h.contacts as () => Promise<readonly { readonly blocked: boolean; readonly canMessage: boolean }[]>
      const profile = h.profile as () => Promise<unknown>
      // the holder is frozen: a copy of its properties with the wrapped methods
      const ds = Object.getOwnPropertyDescriptors(h)
      for (const d of Object.values(ds)) d.configurable = true
      const w = Object.defineProperties({}, ds) as Record<string, unknown>
      Object.defineProperty(w, 'contacts', {
        value: async () => {
          const v = await contacts()
          if (fence.holder === w && fence.hold && v.some((c) => c.canMessage && !c.blocked)) fence.armed = true
          return v
        },
      })
      Object.defineProperty(w, 'profile', {
        value: async () => {
          const v = await profile()
          if (fence.holder === w && fence.armed && fence.hold && !fence.reached) {
            fence.reached = true
            await fence.hold
          }
          return v
        },
      })
      fence.holder ??= w
      fence.real ??= contacts
      return Object.freeze(w)
    },
  }
})

const T0 = Date.parse('2026-10-15T13:30:00-07:00')

const value = <T>(s: ReadStore<Loadable<T>>): T => {
  const v = s.get()
  if (v.status !== 'ready') throw new Error(`store ${v.status}`)
  return v.value
}
const messages = (d: LoopbackDevice, id: ContactId): MessageItem[] =>
  value(d.port.stores.conversation(`c:${id}`) as ReadStore<Loadable<Conversation>>).items.filter((i: ConversationItem): i is MessageItem => i.kind === 'message')

/** A and B, and with `third` C, on the in-memory carrier; A's holder is the one the fence holds */
async function world(third = false) {
  fence.holder = null
  fence.real = null
  fence.armed = false
  fence.hold = null
  fence.reached = false
  const carrier = memoryCarrier()
  const clock = virtualClock(T0, 'America/Los_Angeles')
  const A = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 13 })
  const B = await loopbackDevice({ carrier, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 19 })
  const C = third ? await loopbackDevice({ carrier, id: 'C', name: 'Cem', words: LOOPBACK_PHRASES[2], clock, seed: 23 }) : null
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await carrier.settled()
      await A.port.session()?.idle()
      await B.port.session()?.idle()
      await C?.port.session()?.idle()
      await new Promise((r) => setTimeout(r, 0))
    }
  }
  return { carrier, A, B, C, settle }
}
type World = Awaited<ReturnType<typeof world>>

/** A scans `to`'s card while `to` is offline and writes to it: refused as not-ready, held */
async function heldFor(w: World, to: LoopbackDevice, text: string, draft: string): Promise<ContactId> {
  w.carrier.setOnline(to.id, false)
  const shown = await to.port.trust.showCard().done
  if (!shown.ok) throw new Error('show')
  const scanned = await w.A.port.trust.confirmCard(shown.value.qr).done
  if (!scanned.ok) throw new Error('scan')
  const id = (scanned.value as { contactId: ContactId }).contactId
  const r = await w.A.port.trust.send(`c:${id}`, text, draft).done
  expect(r).toMatchObject({ ok: false, error: { kind: 'refused', code: 'not-ready' } })
  expect(messages(w.A, id).map((m) => [m.text, m.delivery])).toEqual([[text, { phase: 'held', reason: 'not-ready' }]])
  return id
}

/** what A shows of its own messages to `id`, and what `at` received from A */
const outcome = (w: World, id: ContactId, at: LoopbackDevice) => ({
  atA: messages(w.A, id).map((m) => [m.text, m.delivery]),
  received: messages(at, value(at.port.stores.contacts)[0]!.id).map((m) => m.text),
})
const HELD_BLOCKED = { phase: 'held', reason: 'blocked' }

const unblock = async (w: World, id: ContactId) => {
  expect((await w.A.port.trust.unblock({ kind: 'contact', contactId: id }).done).ok).toBe(true)
  await w.settle()
  await w.settle()
}

describe('a block ends the wait of a held message, whenever it falls', () => {
  it('(a) the block is known to the sync before the contact can be written to: not sent, also not after the unblock', async () => {
    const w = await world()
    const id = await heldFor(w, w.B, 'held for you', 'held-1')
    expect((await w.A.port.trust.block({ kind: 'contact', contactId: id }).done).ok).toBe(true)
    await w.settle()
    // held because of the block from the moment the block is taken over, before B is reachable
    expect(messages(w.A, id).map((m) => [m.text, m.delivery])).toEqual([['held for you', HELD_BLOCKED]])
    w.carrier.setOnline('B', true)
    await w.settle()
    await w.settle()
    expect(outcome(w, id, w.B)).toEqual({ atA: [['held for you', HELD_BLOCKED]], received: [] })
    await unblock(w, id)
    expect(outcome(w, id, w.B)).toEqual({ atA: [['held for you', HELD_BLOCKED]], received: [] })
  })

  it('(b) the block falls after the sync read its state and before it sends held messages: the same', async () => {
    const w = await world()
    const id = await heldFor(w, w.B, 'held for you', 'held-1')
    let release!: () => void
    fence.hold = new Promise<void>((r) => (release = r))
    w.carrier.setOnline('B', true)
    await vi.waitFor(() => expect(fence.reached).toBe(true), { timeout: 5000 })
    // the sync holds a state in which B can be written to; the block commits now
    void w.A.port.trust.block({ kind: 'contact', contactId: id }).done
    await vi.waitFor(async () => expect((await fence.real!()).some((c) => c.blocked)).toBe(true))
    release()
    await w.settle()
    await w.settle()
    expect(outcome(w, id, w.B)).toEqual({ atA: [['held for you', HELD_BLOCKED]], received: [] })
    await unblock(w, id)
    expect(outcome(w, id, w.B)).toEqual({ atA: [['held for you', HELD_BLOCKED]], received: [] })
  })

  it('written after the block: refused and not kept once the app knows the block; held as blocked before it does; neither sent after the unblock', async () => {
    const w = await world()
    const id = await heldFor(w, w.B, 'held for you', 'held-1')
    let release!: () => void
    fence.hold = new Promise<void>((r) => (release = r))
    w.carrier.setOnline('B', true)
    await vi.waitFor(() => expect(fence.reached).toBe(true), { timeout: 5000 })
    void w.A.port.trust.block({ kind: 'contact', contactId: id }).done
    await vi.waitFor(async () => expect((await fence.real!()).some((c) => c.blocked)).toBe(true))
    // the library holds the block, the app does not show it yet: the send is taken, and the library refuses it
    const early = w.A.port.trust.send(`c:${id}`, 'before the app knew', 'after-1')
    expect(await early.journaled).toBe(true)
    release()
    expect(await early.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'contact-blocked' } })
    await w.settle()
    await w.settle()
    // the app shows the block: the port refuses, nothing is kept (paper §7.4)
    const late = await w.A.port.trust.send(`c:${id}`, 'after the app knew', 'after-2').done
    expect(late).toMatchObject({ ok: false, error: { kind: 'refused', code: 'contact-blocked' } })
    await w.settle()
    // (both at the same device time: in the order of their ids)
    const shown = [
      ['before the app knew', HELD_BLOCKED],
      ['held for you', HELD_BLOCKED],
    ]
    expect(outcome(w, id, w.B)).toEqual({ atA: shown, received: [] })
    await unblock(w, id)
    expect(outcome(w, id, w.B)).toEqual({ atA: shown, received: [] })
  })

  it('a held message to another contact, not blocked, still goes out once that contact can be written to', async () => {
    const w = await world(true)
    const C = w.C!
    const bId = await heldFor(w, w.B, 'for Bea', 'held-b')
    const cId = await heldFor(w, C, 'for Cem', 'held-c')
    expect((await w.A.port.trust.block({ kind: 'contact', contactId: bId }).done).ok).toBe(true)
    await w.settle()
    w.carrier.setOnline('B', true)
    w.carrier.setOnline('C', true)
    await w.settle()
    await w.settle()
    expect(outcome(w, cId, C)).toEqual({ atA: [['for Cem', { phase: 'delivered', late: false }]], received: ['for Cem'] })
    expect(outcome(w, bId, w.B)).toEqual({ atA: [['for Bea', HELD_BLOCKED]], received: [] })
    await unblock(w, bId)
    expect(outcome(w, bId, w.B)).toEqual({ atA: [['for Bea', HELD_BLOCKED]], received: [] })
  })
})

describe('a block ends the wait under every id of the person', () => {
  it('a message held under the fresh contact of a second meeting is held as blocked once the person it joined is blocked', async () => {
    fence.holder = null
    // the second meeting over the back-code, both offline: A's fresh contact opens from the code and cannot be
    // written to yet; the library joins it into the known contact once they are online
    const w = await twoMeetings()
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
    expect((await w.A.port.trust.block({ kind: 'contact', contactId: known }).done).ok).toBe(true)
    await w.settle()
    w.online(true)
    await w.settle()
    await w.pass(3 * 60_000)
    // joined: the message is filed under the alias and shown in the person's conversation, held by the block
    expect(contactsOf(w.A).map((c) => [c.id, c.aliases])).toEqual([[known, [fresh]]])
    const held = () => (conversationOf(w.A, known)?.items ?? []).filter((i): i is MessageItem => i.kind === 'message').map((m) => [m.text, m.delivery])
    expect(held()).toEqual([['Held for now', HELD_BLOCKED]])
    expect((await w.A.port.trust.unblock({ kind: 'contact', contactId: known }).done).ok).toBe(true)
    await w.settle()
    await w.pass(3 * 60_000)
    expect(held()).toEqual([['Held for now', HELD_BLOCKED]])
    const atB = (conversationOf(w.B, onlyContact(w.B))?.items ?? []).filter((i): i is MessageItem => i.kind === 'message').map((i) => i.text)
    expect(atB).not.toContain('Held for now')
  }, 120_000)
})

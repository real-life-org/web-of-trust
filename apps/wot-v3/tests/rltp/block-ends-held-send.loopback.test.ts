// @vitest-environment node
// A block ends the wait of a held message (Message Tasks 5.1, 6): a message the app holds unsent because the
// relationship is not ready yet is never sent on its own once its contact was blocked, also not after the
// unblock, whenever the block falls. It stays in the conversation as held because of the block. The rule
// holds for the blocked person alone, under every id it has.
import { describe, expect, it, vi } from 'vitest'
import { CARRIER_TICK_MS } from '../../src/adapters/rltp'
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
  real: null as null | (() => Promise<readonly Contact[]>),
  /** holds the holder's next sync before it reads anything (its first profile() read), until it resolves */
  before: null as null | Promise<void>,
  beforeReached: false,
  /** runs after each receive of the holder, before its result returns */
  afterReceive: null as null | (() => Promise<void>),
}))
type Contact = { readonly id: string; readonly aliases: readonly string[]; readonly blocked: boolean; readonly canMessage: boolean }

vi.mock('@real-life/trust-protocol', async (orig) => {
  const real = (await orig()) as { createHolder: (...a: never[]) => Promise<unknown> }
  return {
    ...real,
    createHolder: async (...args: never[]) => {
      const h = (await real.createHolder(...args)) as Record<string, unknown>
      const contacts = h.contacts as () => Promise<readonly Contact[]>
      const profile = h.profile as () => Promise<unknown>
      const receive = h.receive as (...a: unknown[]) => Promise<unknown>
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
      Object.defineProperty(w, 'receive', {
        value: async (...a: unknown[]) => {
          const r = await receive(...a)
          if (fence.holder === w) await fence.afterReceive?.()
          return r
        },
      })
      Object.defineProperty(w, 'profile', {
        value: async () => {
          if (fence.holder === w && fence.before && !fence.beforeReached) {
            fence.beforeReached = true
            await fence.before
          }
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
  fence.before = null
  fence.beforeReached = false
  fence.afterReceive = null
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
    // the sync holds a state in which B can be written to; the block is taken now. Its journal comes after
    // that sync in the serial queue, and the held send the sync starts reads its line after that journal
    const block = w.A.port.trust.block({ kind: 'contact', contactId: id })
    release()
    expect((await block.done).ok).toBe(true)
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
    const block = w.A.port.trust.block({ kind: 'contact', contactId: id })
    // the held sync ends first (the block's journal comes after it in the serial queue); the next sync, which
    // would take the block over, waits before it reads
    release()
    expect(await block.journaled).toBe(true)
    let after!: () => void
    fence.before = new Promise<void>((r) => (after = r))
    await vi.waitFor(async () => expect((await fence.real!()).some((c) => c.blocked)).toBe(true))
    // the library holds the block, the app does not show it yet: the send is taken, and the library refuses it
    const early = w.A.port.trust.send(`c:${id}`, 'before the app knew', 'after-1')
    expect(await early.journaled).toBe(true)
    after()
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

/** A and B met once, then again over the back-code while both were offline: A's fresh contact F of the second
 *  meeting exists apart from the known contact K and cannot be written to yet; a message to F waits, K is blocked.
 *  The library joins F into K (6a.4) only after the recognition over the carrier, once both are online */
async function secondMeeting() {
  fence.holder = null
  fence.real = null
  fence.before = null
  fence.beforeReached = false
  fence.afterReceive = null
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
  const messagesOf = (id: ContactId) => (conversationOf(w.A, id)?.items ?? []).filter((i): i is MessageItem => i.kind === 'message').map((m) => [m.text, m.delivery])
  const atB = () => (conversationOf(w.B, onlyContact(w.B))?.items ?? []).filter((i): i is MessageItem => i.kind === 'message').map((i) => i.text)
  /** device time for the carrier and B, while A's sync is held (A's rest waits for it) */
  const passHeld = async (until: () => Promise<boolean>) => {
    for (let t = 0; t < 5 * 60_000 && !(await until()); t += CARRIER_TICK_MS) await w.passHeld(CARRIER_TICK_MS)
  }
  return { w, known, fresh, messagesOf, atB, passHeld }
}

describe('a block ends the wait under every id the app knows of the person', () => {
  it('the fresh contact of a second meeting is already an alias of the blocked contact: its waiting message is held as blocked, also after the unblock', async () => {
    const { w, known, fresh, messagesOf, atB, passHeld } = await secondMeeting()
    // from the receive that makes F writable on, A's next sync waits before it reads anything: nothing is taken
    // over or sent until the library joined F into K (the syncs before carried F's relationship, so the
    // recognition travels meanwhile)
    let release!: () => void
    fence.afterReceive = async () => {
      if (fence.before || !(await fence.real!()).some((c) => c.id === fresh && c.canMessage)) return
      fence.before = new Promise<void>((r) => (release = r))
    }
    w.online(true)
    const joined = async () => (await fence.real!()).some((c) => c.id === known && c.aliases.includes(fresh))
    await passHeld(joined)
    expect(fence.beforeReached).toBe(true)
    expect(await joined()).toBe(true)
    // the app has not taken the join over yet: the message still waits under F
    expect(messagesOf(fresh)).toEqual([['Held for now', { phase: 'held', reason: 'not-ready' }]])
    release()
    await w.settle()
    await w.pass(60_000)
    expect(contactsOf(w.A).map((c) => [c.id, c.aliases])).toEqual([[known, [fresh]]])
    expect(messagesOf(known)).toEqual([['Held for now', HELD_BLOCKED]])
    expect((await w.A.port.trust.unblock({ kind: 'contact', contactId: known }).done).ok).toBe(true)
    await w.settle()
    await w.pass(3 * 60_000)
    expect(messagesOf(known)).toEqual([['Held for now', HELD_BLOCKED]])
    expect(atB()).not.toContain('Held for now')
  }, 120_000)

  it('the limit of the rule: before the recognition the second meeting is a relationship of its own (RLTP-TRU-6820), so a message waiting for it goes out although the person is blocked under the known id', async () => {
    const { w, fresh, messagesOf } = await secondMeeting()
    // the first document of B that makes F writable is the last one A receives: both phones lose the network in
    // that receive, before anything of the recognition can arrive
    let cut = false
    fence.afterReceive = async () => {
      if (cut || !(await fence.real!()).some((c) => c.id === fresh && c.canMessage)) return
      cut = true
      w.online(false)
    }
    w.online(true)
    for (let i = 0; i < 24 && !cut; i++) {
      w.clock.advance(CARRIER_TICK_MS)
      await w.settle()
    }
    expect(cut).toBe(true)
    await w.settle()
    await w.settle()
    // F stands on its own and can be written to; K is blocked
    expect(contactsOf(w.A).find((c) => c.id === fresh)?.aliases ?? null).toEqual([])
    expect((await fence.real!()).find((c) => c.id === fresh)).toMatchObject({ canMessage: true, blocked: false })
    // the waiting message's act is taken: it is on its way (queued while offline), not held
    expect(messagesOf(fresh).map(([text, d]) => [text, (d as { phase: string }).phase])).toEqual([['Held for now', 'queued']])
  }, 120_000)
})

// @vitest-environment node
// A block gesture, once taken (journaled), ends the wait of every message held for the person as the app
// knows it then, in the journal's own write (CONTACT-ORDER.md "A block ends the wait"); an unblock gives no
// new release. It holds across a failed take-over, a restart, an unblock that replaced the block before it
// ran, a block the library refuses, and a send of the held draft that was already on its way. A journal
// write that fails changes nothing. Another contact's held message still goes out.
import { describe, expect, it, vi } from 'vitest'
import type { ContactId, Conversation, ConversationItem, Loadable, MessageItem, ReadStore } from '../../src/port'
import { secret } from '../../src/port'
import type { AppDb, AppWrite } from '../../src/adapters/rltp/app-db'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, memoryCarrier, type LoopbackDevice } from '../../harness/loopback'

/** the app-db write fault: a write it names fails (counted) */
const writes = vi.hoisted(() => ({ fail: null as null | ((ws: readonly AppWrite[]) => boolean), failed: 0 }))
vi.mock('../../src/adapters/rltp/app-db', async (orig) => {
  const real = (await orig()) as { idbAppDb: (opts: never) => AppDb }
  return {
    ...real,
    idbAppDb: (opts: never): AppDb => {
      const db = real.idbAppDb(opts)
      return {
        name: db.name,
        readAll: () => db.readAll(),
        get: (store, key) => db.get(store, key),
        close: () => db.close(),
        write: async (ws: readonly AppWrite[]) => {
          if (writes.fail?.(ws)) {
            writes.failed++
            throw new Error('the app-db refuses this write')
          }
          return db.write(ws)
        },
      } as AppDb
    },
  }
})
/** the library: A's block can be refused for good; every sendMessage of A is counted */
const lib = vi.hoisted(() => ({ refuseBlock: false, sends: 0, holderA: null as null | Record<string, unknown> }))
vi.mock('@real-life/trust-protocol', async (orig) => {
  const real = (await orig()) as { createHolder: (...a: never[]) => Promise<unknown> }
  return {
    ...real,
    createHolder: async (...args: never[]) => {
      const h = (await real.createHolder(...args)) as Record<string, unknown>
      const block = h.block as (...a: unknown[]) => Promise<unknown>
      const send = h.sendMessage as (...a: unknown[]) => Promise<unknown>
      const ds = Object.getOwnPropertyDescriptors(h)
      for (const d of Object.values(ds)) d.configurable = true
      const w = Object.defineProperties({}, ds) as Record<string, unknown>
      const mine = lib.holderA === null
      Object.defineProperty(w, 'block', { value: async (...a: unknown[]) => (mine && lib.refuseBlock ? { ok: false, code: 'unknown-contact' } : block(...a)) })
      Object.defineProperty(w, 'sendMessage', {
        value: async (...a: unknown[]) => {
          if (mine) lib.sends++
          return send(...a)
        },
      })
      if (mine) lib.holderA = w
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
const HELD_BLOCKED = { phase: 'held', reason: 'blocked' }
const NOT_READY = { phase: 'held', reason: 'not-ready' }
const line = (w: AppWrite) => w.value as { kind?: string; held?: unknown; digest?: unknown } | null
/** a write that carries a message line held as blocked */
const blockedLine = (ws: readonly AppWrite[]) => ws.some((w) => w.store === 'log' && line(w)?.held === 'blocked')
/** the sync's take-over (it writes the applied mark) */
const takeOver = (ws: readonly AppWrite[]) => ws.some((w) => w.store === 'kv' && w.key === 'applied')

async function world() {
  writes.fail = null
  writes.failed = 0
  lib.refuseBlock = false
  lib.sends = 0
  lib.holderA = null
  const carrier = memoryCarrier()
  const clock = virtualClock(T0, 'America/Los_Angeles')
  const A = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 13 })
  const B = await loopbackDevice({ carrier, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 19 })
  const C = await loopbackDevice({ carrier, id: 'C', name: 'Cem', words: LOOPBACK_PHRASES[2], clock, seed: 23 })
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await carrier.settled()
      for (const d of [A, B, C]) await d.port.session()?.idle()
      await new Promise((r) => setTimeout(r, 0))
    }
  }
  /** A scans `to`'s card while `to` is offline and writes to it: refused as not-ready, held */
  const heldFor = async (to: LoopbackDevice, text: string, draft: string): Promise<ContactId> => {
    carrier.setOnline(to.id, false)
    const shown = await to.port.trust.showCard().done
    if (!shown.ok) throw new Error('show')
    const scanned = await A.port.trust.confirmCard(shown.value.qr).done
    if (!scanned.ok) throw new Error('scan')
    const id = (scanned.value as { contactId: ContactId }).contactId
    expect(await A.port.trust.send(`c:${id}`, text, draft).done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'not-ready' } })
    return id
  }
  const reopenA = async () => {
    await A.port.runtime.lock('user')
    await A.port.runtime.unlock.passphrase(secret('harness passphrase'))
    await A.port.runtime.unlock.open()
    await settle()
  }
  const received = (at: LoopbackDevice) => messages(at, value(at.port.stores.contacts)[0]!.id).map((m) => m.text)
  const shown = (id: ContactId) => messages(A, id).map((m) => [m.text, m.delivery])
  const online = async () => {
    carrier.setOnline('B', true)
    carrier.setOnline('C', true)
    await settle()
    await settle()
  }
  const block = (id: ContactId) => A.port.trust.block({ kind: 'contact', contactId: id })
  const unblock = (id: ContactId) => A.port.trust.unblock({ kind: 'contact', contactId: id })
  const blockedAtHolder = async () => (await (lib.holderA!.contacts as () => Promise<readonly { blocked: boolean }[]>)()).some((c) => c.blocked)
  return { carrier, clock, A, B, C, settle, heldFor, reopenA, received, shown, online, block, unblock, blockedAtHolder }
}
type World = Awaited<ReturnType<typeof world>>

/** after the case: B got nothing of the held message, which stays held as blocked; C got its own once */
async function endsHeld(w: World, bId: ContactId, cId: ContactId) {
  await w.online()
  expect(w.shown(bId)).toEqual([['for Bea', HELD_BLOCKED]])
  expect(w.received(w.B)).toEqual([])
  expect(w.shown(cId)).toEqual([['for Cem', { phase: 'delivered', late: false }]])
  expect(w.received(w.C)).toEqual(['for Cem'])
}

describe('a block gesture, once taken, ends the wait of the held messages to the person', () => {
  it('the journal write of the block fails: not taken, the library is not blocked, the message waits as before', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    writes.fail = blockedLine
    const h = w.block(bId)
    expect(await h.journaled).toBe(false)
    await h.done
    writes.fail = null
    await w.settle()
    expect(writes.failed).toBeGreaterThan(0)
    expect(await w.blockedAtHolder()).toBe(false)
    expect(w.shown(bId)).toEqual([['for Bea', NOT_READY]])
  })

  it('the take-over fails, the contact is unblocked, the app restarts: B gets nothing, C its message once', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    const cId = await w.heldFor(w.C, 'for Cem', 'held-c')
    writes.fail = takeOver
    expect((await w.block(bId).done).ok).toBe(true)
    expect((await w.unblock(bId).done).ok).toBe(true)
    await w.settle()
    expect(writes.failed).toBeGreaterThan(0)
    writes.fail = null
    await w.reopenA()
    await endsHeld(w, bId, cId)
  })

  it('the process ends right after the block is journaled; unblock and restart: held', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    const cId = await w.heldFor(w.C, 'for Cem', 'held-c')
    // a take-over that would hold the line fails meanwhile: only the journal's own write can hold it
    writes.fail = (ws) => takeOver(ws) && blockedLine(ws)
    w.A.faults.killAt = 'after-journal'
    const h = w.block(bId)
    expect(await h.journaled).toBe(true)
    await h.done
    await w.reopenA()
    expect((await w.unblock(bId).done).ok).toBe(true)
    await w.settle()
    writes.fail = null
    await w.reopenA()
    await endsHeld(w, bId, cId)
  })

  it('the process ends after the library committed the block, before its done; unblock and restart: held', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    const cId = await w.heldFor(w.C, 'for Cem', 'held-c')
    // the block's done is not written: its record stays open with the library's block committed
    // and a take-over that would hold the line fails meanwhile: only the journal's own write can hold it
    const holding = (ws: readonly AppWrite[]) => takeOver(ws) && blockedLine(ws)
    writes.fail = (ws) => holding(ws) || ws.some((x) => x.store === 'intents' && (x.value as { command?: string; state?: string } | null)?.command === 'block' && (x.value as { state?: string }).state === 'done')
    await w.block(bId).done
    expect(await w.blockedAtHolder()).toBe(true)
    writes.fail = holding
    await w.reopenA()
    expect((await w.unblock(bId).done).ok).toBe(true)
    await w.settle()
    writes.fail = null
    await w.reopenA()
    await endsHeld(w, bId, cId)
  })

  it('an unblock replaces the open block before it ran: held', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    const cId = await w.heldFor(w.C, 'for Cem', 'held-c')
    // the block is taken and stays open without its act (the process "dies" before it)
    w.A.faults.killAt = 'after-journal'
    expect(await w.block(bId).journaled).toBe(true)
    expect(await w.blockedAtHolder()).toBe(false)
    expect((await w.unblock(bId).done).ok).toBe(true)
    await w.settle()
    expect(await w.blockedAtHolder()).toBe(false)
    await endsHeld(w, bId, cId)
  })

  it('the library refuses the block for good: the message stays held as blocked; a new send of the text goes out', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    const cId = await w.heldFor(w.C, 'for Cem', 'held-c')
    lib.refuseBlock = true
    expect((await w.block(bId).done).ok).toBe(false)
    lib.refuseBlock = false
    await endsHeld(w, bId, cId)
    expect((await w.A.port.trust.send(`c:${bId}`, 'for Bea', 'again-b').done).ok).toBe(true)
    await w.settle()
    expect(w.received(w.B)).toEqual(['for Bea'])
  })

  it('a held send waits before its act; a block and an unblock come meanwhile: it never starts', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    // the first act after B comes online is the held message's automatic send: held before its act
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let reached = false
    w.A.faults.hold = async (point) => {
      if (point !== 'act:before' || reached) return
      reached = true
      await gate
    }
    w.carrier.setOnline('B', true)
    await vi.waitFor(() => expect(reached).toBe(true), { timeout: 5000 })
    const block = w.block(bId)
    expect(await block.journaled).toBe(true)
    await vi.waitFor(async () => expect(await w.blockedAtHolder()).toBe(true))
    const sends = lib.sends
    release()
    expect((await block.done).ok).toBe(true)
    expect((await w.unblock(bId).done).ok).toBe(true)
    w.A.faults.hold = null
    await w.settle()
    await w.settle()
    expect(lib.sends).toBe(sends)
    expect(w.shown(bId)).toEqual([['for Bea', HELD_BLOCKED]])
    expect(w.received(w.B)).toEqual([])
  })

  it('a not-ready refusal written late (persistLater) does not make a held-as-blocked message sendable again', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    // the same draft once more while B is not ready: refused not-ready, and its record's write fails once
    let once = true
    writes.fail = (ws) => {
      const hit = once && ws.some((x) => x.store === 'intents' && (x.value as { command?: string; state?: string; outcome?: { ok?: boolean } } | null)?.command === 'send' && (x.value as { state?: string }).state === 'done')
      if (hit) once = false
      return hit
    }
    expect(await w.A.port.trust.send(`c:${bId}`, 'for Bea', 'held-b').done).toMatchObject({ ok: false, error: { code: 'not-ready' } })
    writes.fail = null
    // the block holds the line meanwhile, the unblock is taken over; then the late refusal is written
    expect((await w.block(bId).done).ok).toBe(true)
    expect(w.shown(bId)).toEqual([['for Bea', HELD_BLOCKED]])
    expect((await w.unblock(bId).done).ok).toBe(true)
    await w.settle()
    w.clock.advance(1000)
    await w.settle()
    w.carrier.setOnline('B', true)
    await w.settle()
    await w.settle()
    expect(w.shown(bId)).toEqual([['for Bea', HELD_BLOCKED]])
    expect(w.received(w.B)).toEqual([])
  })

  it('a held send already journaled when the process ended: after block, unblock and restart it does not start', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    // the held message's automatic send is journaled and running, the process ends before its act
    w.A.faults.killAt = 'after-journal'
    w.carrier.setOnline('B', true)
    await vi.waitFor(() => expect(w.A.faults.killAt).toBeNull(), { timeout: 5000 })
    w.carrier.setOnline('B', false)
    const sends = lib.sends
    expect((await w.block(bId).done).ok).toBe(true)
    expect((await w.unblock(bId).done).ok).toBe(true)
    await w.reopenA()
    w.carrier.setOnline('B', true)
    await w.settle()
    await w.settle()
    expect(lib.sends).toBe(sends)
    expect(w.received(w.B)).toEqual([])
    // the record the library never committed is settled by a recovery and expires, before or after the
    // block took the line: either way the message is not sent, and a line held as blocked keeps its reason
    expect([[['for Bea', HELD_BLOCKED]], [['for Bea', { phase: 'expired' }]]]).toContainEqual(w.shown(bId))
  })

  it('a block and an unblock taken while a sync holds the serial queue: both end, in their order', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let reached = false
    w.A.faults.hold = async (point) => {
      if (point !== 'publish:before' || reached) return
      reached = true
      await gate
    }
    // any commit starts a sync; the held one keeps the serial queue
    void w.A.port.trust.foundGroup({ name: 'Garten' }).done
    await vi.waitFor(() => expect(reached).toBe(true))
    const block = w.block(bId)
    const unblock = w.unblock(bId)
    release()
    w.A.faults.hold = null
    expect((await block.done).ok).toBe(true)
    expect((await unblock.done).ok).toBe(true)
    await w.settle()
    expect(await w.blockedAtHolder()).toBe(false)
    expect(w.shown(bId)).toEqual([['for Bea', HELD_BLOCKED]])
  })

  it('the same block taken again while its record is open also holds a message held since', async () => {
    const w = await world()
    const bId = await w.heldFor(w.B, 'for Bea', 'held-b')
    // the block is taken and stays open without its act; a second message is held for B meanwhile
    w.A.faults.killAt = 'after-journal'
    expect(await w.block(bId).journaled).toBe(true)
    expect(await w.A.port.trust.send(`c:${bId}`, 'more for Bea', 'held-b2').done).toMatchObject({ ok: false, error: { code: 'not-ready' } })
    await w.settle()
    expect(w.shown(bId)).toEqual([['for Bea', HELD_BLOCKED], ['more for Bea', NOT_READY]])
    // the same gesture again reuses the open record; its journal write holds the new message too (a take-over
    // that would hold it fails meanwhile)
    writes.fail = (ws) => takeOver(ws) && blockedLine(ws)
    expect(await w.block(bId).journaled).toBe(true)
    await w.settle()
    expect((await w.unblock(bId).done).ok).toBe(true)
    await w.settle()
    writes.fail = null
    await w.reopenA()
    w.carrier.setOnline('B', true)
    await w.settle()
    await w.settle()
    expect(w.shown(bId)).toEqual([['for Bea', HELD_BLOCKED], ['more for Bea', HELD_BLOCKED]])
    expect(w.received(w.B)).toEqual([])
  })
})

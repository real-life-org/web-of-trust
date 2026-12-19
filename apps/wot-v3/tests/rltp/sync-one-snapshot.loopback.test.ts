// @vitest-environment node
// The sync computes from one snapshot of the holder (`holder.views()`, session.ts syncOnce) and takes it
// over in the serial queue. The snapshot can be outdated while it is taken over: what it hands back, what
// it keeps, and what it starts must still be right. Each test holds a sync at a point of that path.
import { describe, expect, it, vi } from 'vitest'
import { IDBDatabase } from 'fake-indexeddb'
import type { ContactId, Conversation, ConversationItem, Loadable, MessageItem, ReadStore, SystemItem } from '../../src/port'
import { createPerfProbe, type MediatorCarrier } from '../../src/adapters/rltp'
import type { CustodyLease } from '../../src/adapters/rltp/transport'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, memoryCarrier, type LoopbackDevice } from '../../harness/loopback'
import { mediatorDouble } from '../../harness/mediator-double'
import { gate, heldViews } from './hold-holder-views'

vi.mock('@real-life/trust-protocol', async (orig) => (await import('./hold-holder-views')).withHeldViews(await orig()))

const T0 = Date.parse('2026-10-15T13:30:00-07:00')

const value = <T>(s: ReadStore<Loadable<T>>): T => {
  const v = s.get()
  if (v.status !== 'ready') throw new Error(`store ${v.status}`)
  return v.value
}
const items = (d: LoopbackDevice, id: ContactId): readonly ConversationItem[] => value(d.port.stores.conversation(`c:${id}`) as ReadStore<Loadable<Conversation>>).items
const messages = (d: LoopbackDevice, id: ContactId): MessageItem[] => items(d, id).filter((i): i is MessageItem => i.kind === 'message')
const commitShown = (d: LoopbackDevice) => Number(d.port.session()!.models()!.revision.split(':')[1])

/** two phones on the in-memory carrier; `who` of each holder is its place in heldViews (A first) */
async function world() {
  heldViews.afterViews = null
  heldViews.provenance = null
  const carrier = memoryCarrier()
  const clock = virtualClock(T0, 'America/Los_Angeles')
  const a = heldViews.created
  const A = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 13 })
  const b = heldViews.created
  const B = await loopbackDevice({ carrier, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 19 })
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await carrier.settled()
      await A.port.session()?.idle()
      await B.port.session()?.idle()
      await new Promise((r) => setTimeout(r, 0))
    }
  }
  return { carrier, clock, A, B, a, b, settle }
}

async function met() {
  const w = await world()
  const shown = await w.B.port.trust.showCard().done
  if (!shown.ok) throw new Error('show')
  if (!(await w.A.port.trust.confirmCard(shown.value.qr).done).ok) throw new Error('scan')
  await w.settle()
  const bId = value(w.B.port.stores.contacts)[0]!.id
  await w.B.port.trust.counterVerify(bId).done
  await w.settle()
  return { ...w, aId: value(w.A.port.stores.contacts)[0]!.id, bId }
}

const inboxOf = async (who: number) => ((await (heldViews.real.get(who)!.inbox as () => Promise<readonly { id: string }[]>)()).map((m) => m.id))

describe('one snapshot per sync', () => {
  it('(7) a message that arrives while a snapshot is taken over stays in the library until a sync that read it takes it', async () => {
    const w = await met()
    // B's first snapshot that holds a message waits after it was made
    const hold = gate()
    let inSnapshot: readonly string[] = []
    heldViews.afterViews = async (who, v) => {
      if (who !== w.b || hold.reached || v.inbox().length === 0) return
      inSnapshot = v.inbox().map((m) => m.id)
      await hold.pass()
    }
    const takesBefore = heldViews.takes.length
    await w.A.port.trust.send(`c:${w.aId}`, 'first', 'd1').done
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    expect(inSnapshot).toHaveLength(1)
    // the second message is committed at B while the snapshot of the first is held
    w.clock.advance(1000)
    await w.A.port.trust.send(`c:${w.aId}`, 'second', 'd2').done
    await vi.waitFor(async () => expect(await inboxOf(w.b)).toHaveLength(2))
    const second = (await inboxOf(w.b)).find((id) => !inSnapshot.includes(id))!
    hold.release()
    heldViews.afterViews = null
    await w.settle()
    const takes = heldViews.takes.slice(takesBefore).filter((t) => t.who === w.b)
    // the first hand-back names what the snapshot held, never the message that came after it
    expect(takes[0]?.ids).toEqual(inSnapshot)
    expect(takes[0]?.left).toEqual([second])
    // a later sync read the second one and took it over: both in the history, each once, the inbox empty
    expect(messages(w.B, w.bId).map((m) => m.text)).toEqual(['first', 'second'])
    expect(await inboxOf(w.b)).toEqual([])
  })

  it('(8) a failed write of the take-over keeps the events and the published commit; the retry takes them over', async () => {
    const w = await world()
    const orig = IDBDatabase.prototype.transaction
    let fail = false
    // the sync's take-over writes kv and log, never intents (the act's own `done` does)
    const tx = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      const stores = args[0]
      if (fail && this.name.startsWith('wot-v3-app-') && args[1] === 'readwrite' && Array.isArray(stores) && stores.includes('kv') && !stores.includes('intents')) throw new Error('take-over storage unavailable')
      return orig.apply(this, args)
    })
    try {
      const shown = await w.B.port.trust.showCard().done
      if (!shown.ok) throw new Error('show')
      await w.settle()
      const before = commitShown(w.A)
      fail = true
      // A's scan commits `encounter.recorded`; the sync that would take it over cannot write
      const scanned = await w.A.port.trust.confirmCard(shown.value.qr).done
      expect(scanned.ok).toBe(true)
      await w.A.port.session()?.idle()
      const real = heldViews.real.get(w.a)!
      const seq = Number((await (real.profile as () => Promise<{ commitSeq: unknown }>)()).commitSeq)
      expect(seq).toBeGreaterThan(before)
      // nothing of the new commit is published: the views taken over (`lastViews`) did not move
      expect(commitShown(w.A)).toBe(before)
      fail = false
      // the retry timer of the failed sync
      w.clock.advance(1000)
      await w.settle()
      expect(commitShown(w.A)).toBeGreaterThanOrEqual(seq)
      const contactId = value(w.A.port.stores.contacts)[0]!.id
      // the contact's first line is the event's (encounter.recorded, kept in `pending` across the failure),
      // not one observed from the views alone
      const first = items(w.A, contactId).filter((i): i is SystemItem => i.kind === 'system')
      expect(first.map((i) => [i.system, i.basis])).toEqual([['outgoing', 'event']])
    } finally {
      tx.mockRestore()
    }
  })

  it('(9) the opening ends while a snapshot computes its provenance: nothing of it is written, published or carried', async () => {
    heldViews.afterViews = null
    heldViews.provenance = null
    const med = mediatorDouble()
    const clock = virtualClock(Date.now(), 'UTC')
    const perf = createPerfProbe()
    const carried: number[] = []
    /** the end of the opening waits here after its gate drained, before the stores are sealed */
    const stopping = gate()
    let holdStop = false
    const wrap = (t: unknown) => {
      const real = t as MediatorCarrier
      return {
        ...real,
        lease(): CustodyLease {
          const l = real.lease()
          return {
            ...l,
            carry(contacts) {
              carried.push(contacts.length)
              l.carry(contacts)
            },
            async stop() {
              if (holdStop && !stopping.reached) await stopping.pass()
              return l.stop()
            },
          }
        },
      } as MediatorCarrier
    }
    const a = heldViews.created
    const A = await loopbackDevice({ carrier: { mediator: med }, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 71, perf, wrap: wrap as never })
    const founded = await A.port.trust.foundGroup({ name: 'Garten' }).done
    expect(founded.ok).toBe(true)
    await A.port.session()?.idle()
    const hold = gate()
    heldViews.provenance = async (who) => {
      if (who !== a || hold.reached) return
      await hold.pass()
    }
    // any commit starts a sync; the act's result is not waited for (it waits for that sync)
    void A.port.trust.foundGroup({ name: 'Wald' }).done
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    // every write transaction of A's app-db from the end of the opening on, by the stores it writes
    const writes: string[][] = []
    const orig = IDBDatabase.prototype.transaction
    const tx = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      if (this.name.startsWith('wot-v3-app-') && args[1] === 'readwrite') writes.push([...(Array.isArray(args[0]) ? args[0] : [args[0]])].sort())
      return orig.apply(this, args)
    })
    try {
      holdStop = true
      const locking = A.port.runtime.lock('user')
      // the end of the opening has begun: from here nothing of the old opening's sync may take over
      await vi.waitFor(() => expect(A.port.session()).toBeNull())
      const published = perf.snapshot().counts['publish'] ?? 0
      const carriedAt = carried.length
      hold.release()
      heldViews.provenance = null
      // the gate drained; the stores are not sealed yet: the held sync goes on as far as it goes
      await vi.waitFor(() => expect(stopping.reached).toBe(true))
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
      // no take-over (kv and log without an intent): an act's own `done` is the act's, not the sync's
      expect(writes.filter((w) => !w.includes('intents'))).toEqual([])
      expect(perf.snapshot().counts['publish'] ?? 0).toBe(published)
      expect(carried.length).toBe(carriedAt)
      stopping.release()
      await locking
    } finally {
      tx.mockRestore()
    }
  })

  it('(10) a contact blocked between the snapshot and sendHeld gets nothing of the held message', async () => {
    const w = await world()
    // A scans while B is offline: A's tuple has no document of B yet, so A holds the message
    w.carrier.setOnline('B', false)
    const shown = await w.B.port.trust.showCard().done
    if (!shown.ok) throw new Error('show')
    const scanned = await w.A.port.trust.confirmCard(shown.value.qr).done
    if (!scanned.ok) throw new Error('scan')
    const aId = (scanned.value as { contactId: ContactId }).contactId
    const r = await w.A.port.trust.send(`c:${aId}`, 'held for you', 'held-1').done
    expect(r).toMatchObject({ ok: false, error: { kind: 'refused', code: 'not-ready' } })
    // A's first snapshot in which the contact can be written to waits after it was made
    const hold = gate()
    heldViews.afterViews = async (who, v) => {
      if (who !== w.a || hold.reached || !v.contacts().some((c) => c.canMessage && !c.blocked)) return
      await hold.pass()
    }
    w.carrier.setOnline('B', true)
    await vi.waitFor(() => expect(hold.reached).toBe(true), { timeout: 5000 })
    // the block commits in the library while the snapshot still shows the contact writable
    void w.A.port.trust.block({ kind: 'contact', contactId: aId }).done
    const real = heldViews.real.get(w.a)!
    await vi.waitFor(async () => expect((await (real.contacts as () => Promise<readonly { blocked: boolean }[]>)()).some((c) => c.blocked)).toBe(true))
    const sends = heldViews.sends.length
    hold.release()
    heldViews.afterViews = null
    await w.settle()
    await w.settle()
    // the outdated snapshot did start the held message's act; the library refused it at the act
    expect(heldViews.sends.slice(sends).filter((x) => x.who === w.a)).toEqual([{ who: w.a, ok: false, code: 'blocked' }])
    const bId = value(w.B.port.stores.contacts)[0]!.id
    // nothing reached B, neither in its history nor in its library's inbox
    expect(messages(w.B, bId).map((m) => m.text)).toEqual([])
    expect(await inboxOf(w.b)).toEqual([])
    // A keeps the text in the conversation, not delivered
    expect(messages(w.A, aId).map((m) => [m.text, m.delivery?.phase])).toEqual([['held for you', expect.not.stringMatching(/^(submitted|accepted|delivered)$/)]])
  })

  it('(11) a delivery ack that is committed before the own message line is written: the status after rest is delivered', async () => {
    const w = await met()
    // A's next snapshot waits until the ack of B is committed at A: the act's line is written after it
    const hold = gate()
    heldViews.afterViews = async (who) => {
      if (who !== w.a || hold.reached) return
      await hold.pass()
    }
    const received = heldViews.receives.get(w.a) ?? 0
    const sent = w.A.port.trust.send(`c:${w.aId}`, 'ack first', 'd1').done
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    // B took the message and its ack came back to A, committed while A's line is not written yet
    await vi.waitFor(() => expect((heldViews.receives.get(w.a) ?? 0) - received).toBeGreaterThan(0))
    await w.carrier.settled()
    expect(messages(w.A, w.aId).some((m) => m.delivery?.phase === 'delivered')).toBe(false)
    hold.release()
    heldViews.afterViews = null
    expect((await sent).ok).toBe(true)
    // the act's result waits for the sync after its line is written: that sync read the ack
    expect(messages(w.A, w.aId).map((m) => [m.text, m.delivery])).toEqual([['ack first', { phase: 'delivered', late: false }]])
    await w.settle()
    expect(messages(w.A, w.aId).map((m) => [m.text, m.delivery])).toEqual([['ack first', { phase: 'delivered', late: false }]])
  })
})

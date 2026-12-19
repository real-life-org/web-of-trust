// @vitest-environment node
// The sync computes from one snapshot of the holder (`holder.views()`, session.ts syncOnce) and takes it
// over in the serial queue. The snapshot can be outdated while it is taken over: what it hands back, what
// it keeps, and what it starts must still be right. Each test holds a sync at a point of that path.
import { describe, expect, it, vi } from 'vitest'
import { IDBDatabase, IDBFactory } from 'fake-indexeddb'
import type { ContactId, Conversation, ConversationItem, Loadable, MessageItem, ReadStore, SystemItem } from '../../src/port'
import { createPerfProbe, type MediatorCarrier } from '../../src/adapters/rltp'
import type { CustodyLease } from '../../src/adapters/rltp/transport'
import { appDbName } from '../../src/adapters/rltp/session'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, memoryCarrier, type LoopbackDevice } from '../../harness/loopback'
import { mediatorDouble, phoneNet } from '../../harness/mediator-double'
import { CARRIER_TICK_MS } from '../../src/adapters/rltp'
import { meetAgain } from './re-meet.world'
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
  /** A's IndexedDB: a test reads the keys of its app-db directly (the values are sealed) */
  const idbA = new IDBFactory()
  const A = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 13, idb: idbA })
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
  return { carrier, clock, A, B, a, b, idbA, settle }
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

/** the keys of a device's app-db history, read from its IndexedDB without the session */
const logKeys = async (idb: IDBFactory, ns: string): Promise<string[]> => {
  const db = await new Promise<IDBDatabase>((ok, no) => {
    const r = idb.open(appDbName(ns))
    r.onsuccess = () => ok(r.result)
    r.onerror = () => no(r.error)
  })
  try {
    return await new Promise<string[]>((ok, no) => {
      const r = db.transaction('log', 'readonly').objectStore('log').getAllKeys()
      r.onsuccess = () => ok(r.result.map(String))
      r.onerror = () => no(r.error)
    })
  } finally {
    db.close()
  }
}

const inboxOf = async (who: number) => ((await (heldViews.real.get(who)!.inbox as () => Promise<readonly { id: string }[]>)()).map((m) => m.id))

/** phone A alone over the mediator double, with a group (it has provenance): its probe, what its session
 *  carried, and the end of its opening held after the gate drained (`holdStop`), before the stores are sealed */
async function mediatorA() {
  heldViews.afterViews = null
  heldViews.provenance = null
  const med = mediatorDouble()
  const clock = virtualClock(Date.now(), 'UTC')
  const perf = createPerfProbe()
  const m = { a: heldViews.created, perf, carried: [] as number[], stopping: gate(), holdStop: false, A: null as unknown as LoopbackDevice }
  const wrap = (t: unknown) => {
    const real = t as MediatorCarrier
    return {
      ...real,
      lease(): CustodyLease {
        const l = real.lease()
        return {
          ...l,
          carry(contacts) {
            m.carried.push(contacts.length)
            l.carry(contacts)
          },
          async stop() {
            if (m.holdStop && !m.stopping.reached) await m.stopping.pass()
            return l.stop()
          },
        }
      },
    } as MediatorCarrier
  }
  m.A = await loopbackDevice({ carrier: { mediator: med }, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 71, perf, wrap: wrap as never })
  const founded = await m.A.port.trust.foundGroup({ name: 'Garten' }).done
  if (!founded.ok) throw new Error('found')
  await m.A.port.session()?.idle()
  return m
}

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
    const m = await mediatorA()
    const hold = gate()
    heldViews.provenance = async (who) => {
      if (who !== m.a || hold.reached) return
      await hold.pass()
    }
    // any commit starts a sync; the act's result is not waited for (it waits for that sync)
    void m.A.port.trust.foundGroup({ name: 'Wald' }).done
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    // every write transaction of A's app-db from the end of the opening on, by the stores it writes
    const writes: string[][] = []
    const orig = IDBDatabase.prototype.transaction
    const tx = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      if (this.name.startsWith('wot-v3-app-') && args[1] === 'readwrite') writes.push([...(Array.isArray(args[0]) ? args[0] : [args[0]])].sort())
      return orig.apply(this, args)
    })
    try {
      m.holdStop = true
      const locking = m.A.port.runtime.lock('user')
      // the end of the opening has begun: from here nothing of the old opening's sync may take over
      await vi.waitFor(() => expect(m.A.port.session()).toBeNull())
      const published = m.perf.snapshot().counts['publish'] ?? 0
      const carriedAt = m.carried.length
      hold.release()
      heldViews.provenance = null
      // the gate drained; the stores are not sealed yet: the held sync goes on as far as it goes
      await vi.waitFor(() => expect(m.stopping.reached).toBe(true))
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
      // no take-over (kv and log without an intent): an act's own `done` is the act's, not the sync's
      expect(writes.filter((w) => !w.includes('intents'))).toEqual([])
      expect(m.perf.snapshot().counts['publish'] ?? 0).toBe(published)
      expect(m.carried.length).toBe(carriedAt)
      m.stopping.release()
      await locking
    } finally {
      tx.mockRestore()
    }
  })

  it('(9) the opening ends while the take-over is being written: the write completes, nothing after it is taken over', async () => {
    const m = await mediatorA()
    // the next take-over write of A (kv and log, no intent) stays open until the test lets it complete
    let arm = true
    let released = false
    let completed = false
    const reached = gate()
    const orig = IDBDatabase.prototype.transaction
    const tx = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      const t = orig.apply(this, args)
      const stores = args[0]
      if (arm && this.name.startsWith('wot-v3-app-') && args[1] === 'readwrite' && Array.isArray(stores) && stores.includes('kv') && !stores.includes('intents')) {
        arm = false
        // a read that asks again until released keeps the transaction from completing
        const os = t.objectStore('kv')
        const spin = () => {
          const r = os.get('-hold-')
          r.onsuccess = () => {
            if (!released) spin()
          }
        }
        spin()
        t.addEventListener('complete', () => (completed = true))
        void reached.pass()
      }
      return t
    })
    try {
      void m.A.port.trust.foundGroup({ name: 'Wald' }).done
      await vi.waitFor(() => expect(reached.reached).toBe(true))
      m.holdStop = true
      const locking = m.A.port.runtime.lock('user')
      // the end of the opening has begun while the write runs; the stores are not sealed yet
      await vi.waitFor(() => expect(m.A.port.session()).toBeNull())
      await vi.waitFor(() => expect(m.stopping.reached).toBe(true))
      const published = m.perf.snapshot().counts['publish'] ?? 0
      const carriedAt = m.carried.length
      released = true
      await vi.waitFor(() => expect(completed).toBe(true))
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
      // the begun write completed; nothing of the old opening was taken over after it
      expect(m.perf.snapshot().counts['publish'] ?? 0).toBe(published)
      expect(m.carried.length).toBe(carriedAt)
      m.stopping.release()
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
    const sends = heldViews.sends.length
    const sent = w.A.port.trust.send(`c:${w.aId}`, 'ack first', 'd1').done
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    await vi.waitFor(() => expect(heldViews.sends.slice(sends).find((x) => x.who === w.a)?.digest).toEqual(expect.any(String)))
    const digest = heldViews.sends.slice(sends).find((x) => x.who === w.a)!.digest!
    const real = heldViews.real.get(w.a)!
    const status = async () => (await (real.deliveryStatus as (d: string) => Promise<{ items: readonly { status: string }[] }>)(digest)).items[0]?.status
    // B took the message and its ack came back to A: the holder has it delivered
    await vi.waitFor(async () => expect(await status()).toBe('delivered'), { timeout: 5000 })
    // while the app has not written its own line of the message yet (the act's done-write waits behind the held sync)
    expect(await logKeys(w.idbA, w.A.ns)).not.toContain('msg:out:d1')
    expect(messages(w.A, w.aId).some((m) => m.delivery?.phase === 'delivered')).toBe(false)
    hold.release()
    heldViews.afterViews = null
    expect((await sent).ok).toBe(true)
    // the act's result waits for the sync after its line is written: that sync read the ack
    expect(messages(w.A, w.aId).map((m) => [m.text, m.delivery])).toEqual([['ack first', { phase: 'delivered', late: false }]])
    await w.settle()
    expect(messages(w.A, w.aId).map((m) => [m.text, m.delivery])).toEqual([['ack first', { phase: 'delivered', late: false }]])
    // the line the check above looked for, by its key, once written
    expect(await logKeys(w.idbA, w.A.ns)).toContain('msg:out:d1')
  })

  it('(carry) a chaining commits while a snapshot is held: the old contacts are carried, then the follow-up carries the chain; messages go once each way', async () => {
    heldViews.afterViews = null
    heldViews.provenance = null
    const med = mediatorDouble()
    const clock = virtualClock(Date.now(), 'UTC')
    type Rel = { id: string; chainedFrom: readonly string[] }
    /** what A's session handed its lease to carry, per call: the relationships and what each chained */
    const carries: Rel[][] = []
    const wrap = (t: unknown) => {
      const real = t as MediatorCarrier
      return {
        ...real,
        lease(): CustodyLease {
          const l = real.lease()
          return {
            ...l,
            carry(contacts) {
              carries.push(contacts.flatMap((c) => c.relationships.map((r) => ({ id: r.id, chainedFrom: [...r.chainedFrom] }))))
              l.carry(contacts)
            },
          }
        },
      } as MediatorCarrier
    }
    const a = heldViews.created
    const A = await loopbackDevice({ carrier: { mediator: { did: med.did, net: phoneNet(med.net).net } }, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 31, ceremony: 'shared-connect', wrap: wrap as never })
    const B = await loopbackDevice({ carrier: { mediator: { did: med.did, net: phoneNet(med.net).net } }, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 37, ceremony: 'shared-connect' })
    const settle = async () => {
      let last = ''
      for (let i = 0, calm = 0; i < 400 && calm < 2; i++) {
        await med.settled()
        await A.port.session()?.idle()
        await B.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
        const busy = [A, B].reduce((n, d) => n + (d.port.session()?.transportBusy() ?? 0) + (d.port.session()?.holderBusy() ?? 0), 0)
        const now = JSON.stringify([A.port.session()?.models()?.revision, B.port.session()?.models()?.revision])
        calm = busy === 0 && now === last ? calm + 1 : 0
        last = now
      }
    }
    const pass = async (ms: number) => {
      for (let t = 0; t < ms; t += CARRIER_TICK_MS) {
        clock.advance(CARRIER_TICK_MS)
        await settle()
      }
    }
    const real = heldViews.real.get(a)!
    const holderRels = async (): Promise<Rel[]> =>
      ((await (real.contacts as () => Promise<readonly { relationships: readonly Rel[] }[]>)()).flatMap((c) => c.relationships.map((r) => ({ id: r.id, chainedFrom: [...r.chainedFrom] }))))
    const chainedNow = async () => (await holderRels()).some((r) => r.chainedFrom.length > 0)
    // the first meeting, then the second one in the ceremony; the library chains the second into the first
    // once device time passes (Trust 6a.4)
    await meetAgain(A, B, settle)
    await pass(60_000)
    await meetAgain(A, B, settle)
    expect(await chainedNow()).toBe(false)
    // A's next snapshot that shows two relationships, none chained, waits after it was made
    const hold = gate()
    heldViews.afterViews = async (who, v) => {
      if (who !== a || hold.reached) return
      const rels = v.contacts().flatMap((c) => c.relationships)
      if (rels.length < 2 || rels.some((r) => r.chainedFrom.length > 0)) return
      await hold.pass()
    }
    // device time without A's rest (A's queue is held): the carrier's turns, B's rest, A's holder work
    for (let t = 0; t < 5 * 60_000 && !(hold.reached && (await chainedNow())); t += CARRIER_TICK_MS) {
      clock.advance(CARRIER_TICK_MS)
      for (let i = 0; i < 40; i++) {
        await med.settled()
        await B.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    expect(hold.reached).toBe(true)
    expect(await chainedNow()).toBe(true)
    const at = carries.length
    hold.release()
    heldViews.afterViews = null
    await pass(30_000)
    const after = carries.slice(at)
    // the held snapshot was carried as it was: two relationships, none chained
    expect(after[0]?.length).toBe(2)
    expect(after[0]?.some((r) => r.chainedFrom.length > 0)).toBe(false)
    // after rest the carrier carries what the holder holds now: the chain
    const last = carries.at(-1)!
    const holderNow = await holderRels()
    expect(last.map((r) => [r.id, [...r.chainedFrom].sort()]).sort()).toEqual(holderNow.map((r) => [r.id, [...r.chainedFrom].sort()]).sort())
    expect(last.some((r) => r.chainedFrom.length > 0)).toBe(true)
    // nothing lost, nothing twice: one message each way after rest
    const bAtA = value(A.port.stores.contacts)[0]!.id
    const aAtB = value(B.port.stores.contacts)[0]!.id
    expect((await A.port.trust.send(`c:${bAtA}`, 'after the chain', 'c1').done).ok).toBe(true)
    expect((await B.port.trust.send(`c:${aAtB}`, 'and back', 'c2').done).ok).toBe(true)
    await pass(15_000)
    expect(messages(B, aAtB).filter((m) => m.text === 'after the chain')).toHaveLength(1)
    expect(messages(A, bAtA).filter((m) => m.text === 'and back')).toHaveLength(1)
    expect(messages(A, bAtA).find((m) => m.text === 'after the chain')?.delivery?.phase).toBe('delivered')
  }, 120_000)

  // Not a rule, a record: what happens today to a message A holds for a contact that is blocked and then unblocked, by
  // when the block falls. (a) the block is taken over before the contact can be written to: sendHeld never
  // picks the message; (b) the block falls between a snapshot that shows the contact writable and sendHeld:
  // the act starts and the library refuses it. Which outcome is wanted is open; this test records today's.
  describe('a held message, a block and an unblock (today, by when the block falls)', () => {
    async function heldAt() {
      const w = await world()
      w.carrier.setOnline('B', false)
      const shown = await w.B.port.trust.showCard().done
      if (!shown.ok) throw new Error('show')
      const scanned = await w.A.port.trust.confirmCard(shown.value.qr).done
      if (!scanned.ok) throw new Error('scan')
      const aId = (scanned.value as { contactId: ContactId }).contactId
      const r = await w.A.port.trust.send(`c:${aId}`, 'held for you', 'held-1').done
      expect(r).toMatchObject({ ok: false, error: { kind: 'refused', code: 'not-ready' } })
      return { w, aId }
    }
    const outcome = (w: Awaited<ReturnType<typeof world>>, aId: ContactId) => {
      const bId = value(w.B.port.stores.contacts)[0]!.id
      return { atA: messages(w.A, aId).map((m) => [m.text, m.delivery]), atB: messages(w.B, bId).map((m) => m.text) }
    }

    it('(a) blocked before the contact can be written to', async () => {
      const { w, aId } = await heldAt()
      expect((await w.A.port.trust.block({ kind: 'contact', contactId: aId }).done).ok).toBe(true)
      await w.settle()
      w.carrier.setOnline('B', true)
      await w.settle()
      await w.settle()
      const blocked = outcome(w, aId)
      expect((await w.A.port.trust.unblock({ kind: 'contact', contactId: aId }).done).ok).toBe(true)
      await w.settle()
      await w.settle()
      // today: held as not-ready while blocked; sent by itself after the unblock
      expect(blocked).toEqual({ atA: [['held for you', { phase: 'held', reason: 'not-ready' }]], atB: [] })
      expect(outcome(w, aId)).toEqual({ atA: [['held for you', { phase: 'delivered', late: false }]], atB: ['held for you'] })
    })

    it('(b) blocked between the snapshot and sendHeld', async () => {
      const { w, aId } = await heldAt()
      const hold = gate()
      heldViews.afterViews = async (who, v) => {
        if (who !== w.a || hold.reached || !v.contacts().some((c) => c.canMessage && !c.blocked)) return
        await hold.pass()
      }
      w.carrier.setOnline('B', true)
      await vi.waitFor(() => expect(hold.reached).toBe(true), { timeout: 5000 })
      void w.A.port.trust.block({ kind: 'contact', contactId: aId }).done
      const real = heldViews.real.get(w.a)!
      await vi.waitFor(async () => expect((await (real.contacts as () => Promise<readonly { blocked: boolean }[]>)()).some((c) => c.blocked)).toBe(true))
      hold.release()
      heldViews.afterViews = null
      await w.settle()
      await w.settle()
      const blocked = outcome(w, aId)
      expect((await w.A.port.trust.unblock({ kind: 'contact', contactId: aId }).done).ok).toBe(true)
      await w.settle()
      await w.settle()
      // today: the refused act marks the message held as blocked; sendHeld picks only not-ready, so it stays
      // unsent after the unblock
      expect(blocked).toEqual({ atA: [['held for you', { phase: 'held', reason: 'blocked' }]], atB: [] })
      expect(outcome(w, aId)).toEqual({ atA: [['held for you', { phase: 'held', reason: 'blocked' }]], atB: [] })
    })
  })
})

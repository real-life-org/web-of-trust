// @vitest-environment node
// A message shows in its conversation once its intent is journaled (session.ts `showJournaled`): the first
// publish that carries its line (phase `committing`, from the journal) waits neither for the act, nor for
// the sync's `quiet()`, nor for a holder read. Published models never run backwards and never lose a line
// they showed; a send the library holds (not ready, blocked) shows first what it showed before.
import { describe, expect, it, vi } from 'vitest'
import type { ContactId, Conversation, ConversationItem, Loadable, MessageItem, ReadStore } from '../../src/port'
import { virtualClock } from '../../src/platform/fake'
import { LOOPBACK_PHRASES, loopbackDevice, memoryCarrier, type LoopbackDevice } from '../../harness/loopback'
import { gate, heldViews } from './hold-holder-views'

vi.mock('@real-life/trust-protocol', async (orig) => (await import('./hold-holder-views')).withHeldViews(await orig()))

const T0 = Date.parse('2026-10-15T13:30:00-07:00')

const value = <T>(s: ReadStore<Loadable<T>>): T => {
  const v = s.get()
  if (v.status !== 'ready') throw new Error(`store ${v.status}`)
  return v.value
}
const conversation = (d: LoopbackDevice, id: string) => d.port.stores.conversation(`c:${id}`) as ReadStore<Loadable<Conversation>>
const messages = (d: LoopbackDevice, id: string): MessageItem[] => value(conversation(d, id)).items.filter((i: ConversationItem): i is MessageItem => i.kind === 'message')

/** a revision as its ordered parts: generation, commitSeq, app seq */
const parts = (r: string) => r.split(':').map(Number) as [number, number, number]
const before = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]!
  return false
}

/** every model the conversation store of `d` toward `id` showed, in order: its revision and each message's
 *  text with its phase */
function recorder(d: LoopbackDevice, id: string) {
  const shown: { rev: string; items: readonly (readonly [string, string])[] }[] = []
  let last: unknown = null
  const take = () => {
    const v = conversation(d, id).get()
    // every model the store handed out once (it notifies only when its value changed): a revision used twice
    // shows as one that did not grow
    if (v.status !== 'ready' || v === last) return
    last = v
    shown.push({ rev: v.asOf, items: v.value.items.filter((i): i is MessageItem => i.kind === 'message').map((m) => [m.text, m.delivery?.phase ?? 'received'] as const) })
  }
  const off = conversation(d, id).subscribe(take)
  take()
  return {
    shown,
    off,
    /** the phases one text showed, in order, repeats folded */
    phases(text: string) {
      const out: string[] = []
      for (const s of shown) {
        const p = s.items.find(([t]) => t === text)?.[1]
        if (p !== undefined && out.at(-1) !== p) out.push(p)
      }
      return out
    },
    /** the first model showing `text` and whether a later one lost it; the revisions never run backwards */
    judge(texts: readonly string[]) {
      const backwards = shown.slice(1).filter((s, i) => !before(shown[i]!.rev, s.rev)).map((s, i) => `${shown[i]!.rev} -> ${s.rev}`)
      const lost: string[] = []
      for (const text of texts) {
        const first = shown.findIndex((s) => s.items.some(([t]) => t === text))
        if (first < 0) lost.push(`${text}: never shown`)
        else if (shown.slice(first).some((s) => !s.items.some(([t]) => t === text))) lost.push(`${text}: lost after ${shown[first]!.rev}`)
      }
      return { backwards, lost }
    },
  }
}

/** A and B on the in-memory carrier; A is holder `a`. With `ready`, the two met and B counter-verified */
async function world(ready = true) {
  heldViews.beforeViews = null
  heldViews.afterViews = null
  heldViews.beforeSend = null
  heldViews.afterReceive = null
  const carrier = memoryCarrier()
  const clock = virtualClock(T0, 'America/Los_Angeles')
  const a = heldViews.created
  const A = await loopbackDevice({ carrier, id: 'A', name: 'Al', words: LOOPBACK_PHRASES[0], clock, seed: 13 })
  const B = await loopbackDevice({ carrier, id: 'B', name: 'Bea', words: LOOPBACK_PHRASES[1], clock, seed: 19 })
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await carrier.settled()
      await A.port.session()?.idle()
      await B.port.session()?.idle()
      await new Promise((r) => setTimeout(r, 0))
    }
  }
  if (!ready) carrier.setOnline('B', false)
  const shown = await B.port.trust.showCard().done
  if (!shown.ok) throw new Error('show')
  if (!(await A.port.trust.confirmCard(shown.value.qr).done).ok) throw new Error('scan')
  await settle()
  const aId = value(A.port.stores.contacts)[0]!.id
  if (ready) {
    const bId = value(B.port.stores.contacts)[0]!.id
    await B.port.trust.counterVerify(bId).done
    await settle()
  }
  return { carrier, clock, A, B, a, settle, aId, bId: ready ? value(B.port.stores.contacts)[0]!.id : null }
}

describe('a message shows once its intent is journaled', () => {
  it('while the act and every holder read are held: the line shows as committing; then submitted, delivered, never lost', async () => {
    const w = await world()
    const rec = recorder(w.A, w.aId)
    const views = gate()
    const act = gate()
    heldViews.beforeViews = async (who) => {
      if (who === w.a) await views.pass()
    }
    heldViews.beforeSend = async (who) => {
      if (who === w.a) await act.pass()
    }
    // a read begun before the gate still returns: waited out before the count is taken
    const begun = heldViews.viewsBegun.get(w.a) ?? 0
    await vi.waitFor(() => expect(heldViews.views.get(w.a) ?? 0).toBe(begun))
    const viewsBefore = heldViews.views.get(w.a) ?? 0
    const sendsBefore = heldViews.sends.length
    const h = w.A.port.trust.send(`c:${w.aId}`, 'hello Bea', 'draft-1')
    expect(await h.journaled).toBe(true)
    await vi.waitFor(() => expect(rec.phases('hello Bea')).toEqual(['committing']))
    // nothing of the holder answered meanwhile: no snapshot read, the act not through
    expect(heldViews.views.get(w.a) ?? 0).toBe(viewsBefore)
    expect(heldViews.sends.length).toBe(sendsBefore)
    await vi.waitFor(() => expect(act.reached).toBe(true))
    expect(heldViews.sends.length).toBe(sendsBefore)
    heldViews.beforeViews = null
    heldViews.beforeSend = null
    act.release()
    views.release()
    expect((await h.done).ok).toBe(true)
    await w.settle()
    await w.settle()
    expect(messages(w.B, w.bId!).map((m) => m.text)).toEqual(['hello Bea'])
    const phases = rec.phases('hello Bea')
    expect(phases[0]).toBe('committing')
    expect(phases.at(-1)).toBe('delivered')
    // in the order of delivery, each phase at most once
    const order = ['committing', 'submitted', 'accepted', 'delivered']
    expect(phases.map((p) => order.indexOf(p))).toEqual([...phases.map((p) => order.indexOf(p))].sort((x, y) => x - y))
    expect(phases.every((p) => order.includes(p))).toBe(true)
    expect(rec.judge(['hello Bea'])).toEqual({ backwards: [], lost: [] })
    rec.off()
  }, 60_000)

  // The events around a send, in every order: a sync of A already running when the events start (held
  // after its holder snapshot, or after its app snapshot and before it publishes: a record journaled then is
  // not in what it publishes), or none; and two sends of A and an incoming message from B. Each send's line
  // shows no later than its act reaches the library; revisions never run backwards; nothing shown is lost.
  const EVENTS = ['send1', 'send2', 'incoming'] as const
  const permutations = <T>(xs: readonly T[]): T[][] => (xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])))
  const HELD = { none: 'no sync held', views: 'a sync held after its holder snapshot', app: 'a publish held after its app snapshot' } as const
  const ORDERS = (Object.keys(HELD) as (keyof typeof HELD)[]).flatMap((syncHeld) => permutations(EVENTS).map((order) => ({ syncHeld, order })))

  it.each(ORDERS.map((o, i) => [`${HELD[o.syncHeld]}: ${o.order.join(', ')}`, i] as const))('%s', async (_name, i) => {
    const { syncHeld, order } = ORDERS[i]!
    const w = await world()
    const rec = recorder(w.A, w.aId)
    const text = { send1: `first ${i}`, send2: `second ${i}`, incoming: `from Bea ${i}` }
    /** at each act's start in the library: whether the published model already showed its text */
    const atAct: { text: string; shown: boolean }[] = []
    heldViews.beforeSend = (who, _contact, t) => {
      if (who !== w.a) return
      const c = w.A.port.session()!.models()!.conversations.get(`c:${w.aId}`)
      atAct.push({ text: t, shown: !!c?.items.some((x) => x.kind === 'message' && x.text === t) })
    }
    const hold = gate()
    if (syncHeld === 'views') {
      heldViews.afterViews = async (who) => {
        if (who === w.a && !hold.reached) await hold.pass()
      }
    }
    if (syncHeld === 'app') {
      w.A.faults.hold = async (point) => {
        if (point === 'publish:read' && !hold.reached) await hold.pass()
      }
    }
    if (syncHeld !== 'none') {
      // a sync of A starts and is held: B writes, A takes the message in
      void w.B.port.trust.send(`c:${w.bId}`, `opening ${i}`, `open-${i}`).done
      await vi.waitFor(() => expect(hold.reached).toBe(true))
    }
    const handles: Promise<unknown>[] = []
    for (const e of order) {
      if (e === 'incoming') {
        const received = heldViews.receives.get(w.a) ?? 0
        handles.push(w.B.port.trust.send(`c:${w.bId}`, text.incoming, `in-${i}`).done)
        await vi.waitFor(() => expect(heldViews.receives.get(w.a) ?? 0).toBeGreaterThan(received))
      } else {
        const h = w.A.port.trust.send(`c:${w.aId}`, text[e], `${e}-${i}`)
        expect(await h.journaled).toBe(true)
        handles.push(h.done)
      }
    }
    hold.release()
    heldViews.afterViews = null
    w.A.faults.hold = null
    await Promise.all(handles)
    await w.settle()
    await w.settle()
    heldViews.beforeSend = null
    rec.off()
    expect(atAct.map((x) => x.text).sort()).toEqual([text.send1, text.send2].sort())
    expect(atAct.filter((x) => !x.shown)).toEqual([])
    expect(rec.judge([text.send1, text.send2, text.incoming])).toEqual({ backwards: [], lost: [] })
    expect(messages(w.A, w.aId).filter((m) => m.delivery !== null).map((m) => [m.text, m.delivery?.phase])).toEqual(
      expect.arrayContaining([
        [text.send1, 'delivered'],
        [text.send2, 'delivered'],
      ]),
    )
  }, 60_000)
})

// What a held send showed first before the early publish (measured against main 0216f352): the journal alone
// cannot tell a send the library will hold, and the old first publish came after the act but before its
// refusal was written, from the same journal record: `committing`, then `held`. A contact the published
// model shows blocked is refused before the journal (index.ts `send`): nothing is shown, now as before.
describe('a send the library holds shows first what it showed before', () => {
  it('to a contact that is not ready: committing, then held as not-ready', async () => {
    const w = await world(false)
    const rec = recorder(w.A, w.aId)
    const r = await w.A.port.trust.send(`c:${w.aId}`, 'not yet', 'held-1').done
    expect(r).toMatchObject({ ok: false, error: { kind: 'refused', code: 'not-ready' } })
    await w.settle()
    rec.off()
    expect(rec.phases('not yet')).toEqual(['committing', 'held'])
    expect(messages(w.A, w.aId).map((m) => [m.text, m.delivery])).toEqual([['not yet', { phase: 'held', reason: 'not-ready' }]])
  }, 60_000)

  it('to a contact the published model shows blocked: refused before the journal, never shown', async () => {
    const w = await world()
    expect((await w.A.port.trust.block({ kind: 'contact', contactId: w.aId as ContactId }).done).ok).toBe(true)
    await w.settle()
    const rec = recorder(w.A, w.aId)
    const r = await w.A.port.trust.send(`c:${w.aId}`, 'after the block', 'held-2').done
    await w.settle()
    rec.off()
    expect(r).toMatchObject({ ok: false, error: { kind: 'refused', code: 'contact-blocked' } })
    expect(rec.phases('after the block')).toEqual([])
  }, 60_000)

  it('to a contact blocked in the library while the sync that shows the block is held: committing, then held as blocked', async () => {
    const w = await world()
    const rec = recorder(w.A, w.aId)
    const hold = gate()
    heldViews.afterViews = async (who, v) => {
      if (who === w.a && !hold.reached && v.contacts().some((c) => c.blocked)) await hold.pass()
    }
    const block = w.A.port.trust.block({ kind: 'contact', contactId: w.aId as ContactId })
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    const sends = heldViews.sends.length
    // the published model does not show the block yet: the send is journaled, its act refused by the library
    const h = w.A.port.trust.send(`c:${w.aId}`, 'into the block', 'held-3')
    expect(await h.journaled).toBe(true)
    await vi.waitFor(() => expect(heldViews.sends.slice(sends)).toEqual([expect.objectContaining({ who: w.a, ok: false, code: 'blocked' })]))
    hold.release()
    heldViews.afterViews = null
    expect((await block.done).ok).toBe(true)
    expect(await h.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'contact-blocked' } })
    await w.settle()
    rec.off()
    expect(rec.phases('into the block')).toEqual(['committing', 'held'])
    expect(messages(w.A, w.aId).map((m) => [m.text, m.delivery])).toEqual([['into the block', { phase: 'held', reason: 'blocked' }]])
  }, 60_000)
})

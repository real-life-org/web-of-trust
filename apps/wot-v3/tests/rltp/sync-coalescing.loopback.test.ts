// @vitest-environment node
// One model build per commit burst (architecture §3.1 collector): commits that arrive while a sync
// waits or runs join one follow-up; the published projection after rest is never older than the
// last commit (Anton 22.10., review 432). A sync computes from one snapshot (`holder.views()`): one that
// is outdated while it is taken over is caught up by the follow-up.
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
const messages = (d: LoopbackDevice, id: ContactId): MessageItem[] =>
  value(d.port.stores.conversation(`c:${id}`) as ReadStore<Loadable<Conversation>>).items.filter((i: ConversationItem): i is MessageItem => i.kind === 'message')

async function world() {
  const carrier = memoryCarrier()
  const clock = virtualClock(T0, 'America/Los_Angeles')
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
  const shown = await B.port.trust.showCard().done
  if (!shown.ok) throw new Error('show')
  if (!(await A.port.trust.confirmCard(shown.value.qr).done).ok) throw new Error('scan')
  await settle()
  const bId = value(B.port.stores.contacts)[0]!.id
  await B.port.trust.counterVerify(bId).done
  await settle()
  return { carrier, clock, A, B, settle, aId: value(A.port.stores.contacts)[0]!.id, bId }
}

describe('sync coalescing', () => {
  it('a burst of commits after the snapshot of a build: the follow-up takes every message over once, the projection ends at the last commit', async () => {
    const w = await world()
    const N = 6
    w.carrier.setOnline('B', false)
    for (let i = 0; i < N; i++) await w.A.port.trust.send(`c:${w.aId}`, `message ${i}`, `draft-${i}`).done
    await w.settle()
    // B's holder is the second one created. Its first snapshot after going online is held after it was
    // made, until every message of the burst is committed and the carrier is at rest: the burst lands
    // after the snapshot, whatever the machine's speed (no turn count or wall time decides it)
    const hold = gate()
    let snapshot: string | null = null
    heldViews.afterViews = async (who, v) => {
      if (who !== 1 || hold.reached) return
      snapshot = v.commitSeq
      await hold.pass()
    }
    const received = heldViews.receives.get(1) ?? 0
    const viewsBefore = heldViews.views.get(1) ?? 0
    /** B's commits from going online to rest, by their events ('-': none, e.g. a take-over or a hand-over) */
    const commits: string[] = []
    ;(heldViews.real.get(1)!.subscribe as (cb: (c: { commitSeq: string; events: readonly { type: string }[] }) => void) => void)((c) => commits.push(c.events.map((e) => e.type).join('+') || '-'))
    w.carrier.setOnline('B', true)
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    await vi.waitFor(() => expect((heldViews.receives.get(1) ?? 0) - received).toBe(N))
    await w.carrier.settled()
    const real = heldViews.real.get(1)!
    const seqOf = async () => Number((await (real.profile as () => Promise<{ commitSeq: unknown }>)()).commitSeq)
    // the held snapshot is outdated: the burst committed after it
    expect(await seqOf()).toBeGreaterThan(Number(snapshot))
    hold.release()
    heldViews.afterViews = null
    await w.settle()
    // the projection after rest shows every message of the burst, each once
    expect(messages(w.B, w.bId).map((m) => m.text).sort()).toEqual(Array.from({ length: N }, (_, i) => `message ${i}`).sort())
    // after rest the projection shows the holder's last commit: a commit that came during a build got
    // its follow-up (round 9 R1)
    const shown = Number(w.B.port.session()!.models()!.revision.split(':')[1])
    expect(shown).toBe(await seqOf())
    // the library's inbox is empty: every message was taken over and handed back
    expect(await w.B.port.session()?.inboxSize()).toBe(0)
    // How many builds: the held one; one follow-up that every commit joins until it starts (the burst, the
    // held build's takeMessages, the hand-overs of B's acks); one more for what commits while that one runs
    // (its own takeMessages commits again). That one finds nothing to take and commits nothing itself, so a
    // fourth comes only from a transport report committing while the third runs. Runs here saw two or
    // three. One build per commit would be as many builds as commits (more than N)
    const builds = (heldViews.views.get(1) ?? 0) - viewsBefore
    expect(commits.filter((c) => c === 'message.received')).toHaveLength(N)
    expect(commits.length).toBeGreaterThan(N)
    expect(builds).toBeGreaterThanOrEqual(2)
    expect(builds).toBeLessThanOrEqual(4)
  })
})

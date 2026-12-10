// @vitest-environment node
// Commands of the contact order open across a join of two contacts (issue #566; CONTACT-ORDER.md "A contact
// joined meanwhile"): a gesture taken for the fresh contact of a second meeting, or for the known one, before
// the app read their join and run only after it (held, a failure, a restart). No gesture lifts a restriction
// of a person it did not see; a restriction taken for either contact holds for the person; the last gesture
// taken on the person sets its state; no record stays open; a block is whole.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as AppDbModule from '../../src/adapters/rltp/app-db'
import type { AppDb } from '../../src/adapters/rltp/app-db'
import type { IntentRecord } from '../../src/adapters/rltp/journal'
import type { ContactId, IntentHandle } from '../../src/port'
import { secret } from '../../src/port'
import { CARRIER_TICK_MS } from '../../src/adapters/rltp'
import { LOOPBACK_PASSPHRASE, type LoopbackDevice } from '../../harness/loopback'
import { contactsOf, detailOf, metTwice, secondCeremony, type World } from './re-meet.world'

// a part of an act failing in the library's store: the pause of a block, the resume of an unblock
const lib = vi.hoisted(() => ({ failPause: 0, failBlock: 0 }))
vi.mock('@real-life/trust-protocol', async (original) => {
  const real = await original<{ createHolder: (...args: unknown[]) => Promise<{ pauseTrust(...a: unknown[]): Promise<unknown>; block(...a: unknown[]): Promise<unknown> }> }>()
  return {
    ...real,
    createHolder: async (...args: unknown[]) => {
      const h = await real.createHolder(...args)
      return {
        ...h,
        pauseTrust: async (...a: unknown[]) => {
          if (lib.failPause > 0) {
            lib.failPause -= 1
            throw new Error('injected storage failure in the pause')
          }
          return h.pauseTrust(...a)
        },
        block: async (...a: unknown[]) => {
          if (lib.failBlock > 0) {
            lib.failBlock -= 1
            throw new Error('injected storage failure in the block')
          }
          return h.block(...a)
        },
      }
    },
  }
})
// every app-db the devices open, to edit the intent journal
const dbs: AppDb[] = []
vi.mock('../../src/adapters/rltp/app-db', async (original) => {
  const real = await original<typeof AppDbModule>()
  return {
    ...real,
    idbAppDb: (opts: Parameters<typeof real.idbAppDb>[0]) => {
      const db = real.idbAppDb(opts)
      dbs.push(db)
      return db
    },
  }
})
/** the journal that holds `actId`, with its db */
async function journalOf(actId: string): Promise<{ db: AppDb; record: IntentRecord }> {
  for (const db of [...dbs].reverse()) {
    try {
      const r = (await db.readAll()).intents.get(actId) as IntentRecord | undefined
      if (r) return { db, record: r }
    } catch {
      // a closed db (an ended opening)
    }
  }
  throw new Error(`no journal holds ${actId}`)
}
afterEach(() => {
  lib.failPause = 0
  lib.failBlock = 0
})

type Gesture = 'block' | 'unblock' | 'giveTrust' | 'withdrawTrust'
const issue = (d: LoopbackDevice, g: Gesture, id: ContactId): IntentHandle<void> =>
  g === 'block' || g === 'unblock' ? d.port.trust[g]({ kind: 'contact', contactId: id }) : d.port.trust[g](id)
const turns = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 0))
  if (!ok()) throw new Error('never reached')
}
/** a gate for the first time a point is reached: the caller releases it */
function gate() {
  let open: () => void = () => undefined
  const p = new Promise<void>((r) => (open = r))
  return { p, open }
}
async function reopen(d: LoopbackDevice) {
  await d.port.runtime.lock('user')
  expect((await d.port.runtime.unlock.passphrase(secret(LOOPBACK_PASSPHRASE))).ok).toBe(true)
  expect((await d.port.runtime.unlock.open()).ok).toBe(true)
}
const state = (d: LoopbackDevice, id: ContactId) => {
  const c = detailOf(d, id)
  return { blocked: c?.blocked, given: c?.trust.given }
}
/** the block and the pause that belongs to it */
const held = (d: LoopbackDevice, id: ContactId) => {
  const c = detailOf(d, id)
  return { blocked: c?.blocked, paused: c?.trust.paused }
}
const openOrdered = (d: LoopbackDevice) => d.port.stores.intents.get().filter((i) => ['block', 'unblock', 'giveTrust', 'withdrawTrust', 'setPaused', 'setClass'].includes(i.command)).map((i) => i.command)

/** a world with A and B met twice, the second meeting not chained yet: A's known contact and fresh contact */
async function beforeChaining() {
  const { w } = await metTwice({ first: 'shared-connect', second: 'carrier', scanner: 'A' }, 0)
  const fresh = secondCeremony(w.A)?.contactId as ContactId
  const known = contactsOf(w.A).map((c) => c.id).find((id) => id !== fresh) as ContactId
  expect(contactsOf(w.A).map((c) => c.id).sort()).toEqual([fresh, known].sort())
  /** device time until the second meeting is chained (the session's sections may be held: no idle of A) */
  const chain = async () => {
    await w.passHeld(3 * 60_000)
    expect(contactsOf(w.A).map((c) => c.id)).toEqual([known])
    expect(contactsOf(w.A)[0]?.aliases).toContain(fresh)
  }
  return { w, fresh, known, chain }
}
const rest = async (w: World) => {
  await w.settle()
  await w.pass(4 * CARRIER_TICK_MS)
}


describe('a lifting gesture taken before the join lifts nothing after it', () => {
  it('two sections started before the chaining: unblock(fresh) journaled and held before its act, block(known) taken and done before the chaining: the person ends blocked', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    const g = gate()
    let first: string | null = null
    w.A.faults.hold = async (p, actId) => {
      if (p !== 'act:before') return
      first ??= actId
      if (actId === first) await g.p
    }
    const h1 = issue(w.A, 'unblock', fresh)
    await turns(() => first !== null)
    // two persons still: the block goes through while the unblock waits
    const h2 = issue(w.A, 'block', known)
    expect((await h2.done).ok).toBe(true)
    await chain()
    g.open()
    w.A.faults.hold = null
    await h1.done
    await rest(w)
    expect(state(w.A, known).blocked).toBe(true)
  }, 120_000)

  it('unblock(fresh) journaled and held before its act, block(known) taken after the chaining: the person ends blocked', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    const g = gate()
    let first: string | null = null
    w.A.faults.hold = async (p, actId) => {
      if (p !== 'act:before') return
      first ??= actId
      if (actId === first) await g.p
    }
    const h1 = issue(w.A, 'unblock', fresh)
    await turns(() => first !== null)
    await chain()
    const h2 = issue(w.A, 'block', known)
    // the later block may wait for the earlier unblock; it is let go now
    g.open()
    w.A.faults.hold = null
    await Promise.all([h1.done, h2.done])
    await rest(w)
    expect(state(w.A, known).blocked).toBe(true)
  }, 120_000)

  for (const [g1, g2] of [['unblock', 'block'], ['block', 'unblock']] as const) {
    for (const recovery of ['automatic', 'at reopening'] as const) {
      it(`recovery with the same seq and time: ${g1}(fresh), ${g2}(known), both journaled and cut before their act; chained; recovered ${recovery}: the person ends blocked`, async () => {
        const { w, fresh, known, chain } = await beforeChaining()
        if (g1 === 'unblock') {
          expect((await issue(w.A, 'block', fresh).done).ok).toBe(true)
          await w.settle()
        }
        // both cut after their journal: the same seq (1, in two ids' queues), the same device time
        w.A.faults.killAt = 'after-journal'
        await issue(w.A, g1, fresh).done
        w.A.faults.killAt = 'after-journal'
        await issue(w.A, g2, known).done
        // their recovery held until the chaining is done
        const g = gate()
        w.A.faults.hold = async (p) => {
          if (p === 'act:before') await g.p
        }
        await chain()
        if (recovery === 'at reopening') {
          g.open()
          w.A.faults.hold = null
          await reopen(w.A)
        } else {
          g.open()
          w.A.faults.hold = null
        }
        await rest(w)
        await w.pass(70_000)
        // unblock(fresh) lifts nothing after the join; block(fresh) restricts and runs behind the unblock
        expect(state(w.A, known).blocked).toBe(true)
      }, 120_000)
    }
  }

  it('unblock(fresh) cut after its journal, block(known) done; its recovery and the chaining come on the same clock, nothing held: the person ends blocked', async () => {
    // the act carries the fresh contact's mark: before the chaining it is that contact's own unblock, after
    // it the library refuses it
    const { w, fresh, known, chain } = await beforeChaining()
    w.A.faults.killAt = 'after-journal'
    await issue(w.A, 'unblock', fresh).done
    expect((await issue(w.A, 'block', known).done).ok).toBe(true)
    await chain()
    await reopen(w.A)
    await rest(w)
    await w.pass(70_000)
    expect(state(w.A, known).blocked).toBe(true)
    expect(w.A.port.stores.intents.get().filter((i) => i.command === 'unblock')).toEqual([])
  }, 120_000)
})

describe('a part committed before the join, a gesture on the known contact, the same gesture again', () => {
  it('unblock(fresh) with its unblock committed and its resume failed, block(known), chained, recovered: the person stays blocked and paused', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    expect((await issue(w.A, 'block', fresh).done).ok).toBe(true)
    await w.settle()
    // the resume fails at the gesture and at every recovery until the chaining is done
    lib.failPause = 1000
    await issue(w.A, 'unblock', fresh).done
    await w.A.port.session()?.idle()
    expect(openOrdered(w.A)).toEqual(['unblock'])
    expect(held(w.A, fresh)).toEqual({ blocked: false, paused: true })
    lib.failPause = 0
    // its recovery held until the block of the known contact and the chaining are done
    const g = gate()
    w.A.faults.hold = async (p) => {
      if (p === 'act:before') await g.p
    }
    const blockKnown = issue(w.A, 'block', known)
    await chain()
    g.open()
    w.A.faults.hold = null
    await blockKnown.done
    await reopen(w.A)
    await rest(w)
    await w.pass(70_000)
    // the open resume would lift the pause of the person: it does not run
    expect(held(w.A, known)).toEqual({ blocked: true, paused: true })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('block(fresh) with its block committed and its pause failed, chained, unblock(known) taken on the person: the last gesture sets the state, the left-over block is replaced whole', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    lib.failPause = 1000
    await issue(w.A, 'block', fresh).done
    await w.A.port.session()?.idle()
    expect(openOrdered(w.A)).toEqual(['block'])
    expect(held(w.A, fresh)).toEqual({ blocked: true, paused: false })
    // its recovery held until the chaining is done
    const cut = w.A.port.stores.intents.get().find((i) => i.command === 'block')!.actId
    const g = gate()
    w.A.faults.hold = async (p, actId) => {
      if (p === 'act:before' && actId === cut) await g.p
    }
    lib.failPause = 0
    await chain()
    const h = issue(w.A, 'unblock', known)
    g.open()
    w.A.faults.hold = null
    expect((await h.done).ok).toBe(true)
    await reopen(w.A)
    await rest(w)
    await w.pass(70_000)
    expect(held(w.A, known)).toEqual({ blocked: false, paused: false })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('an unblock(fresh) that replaced a half-done block(fresh) and is refused after the join leaves the block whole: blocked and paused', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    lib.failPause = 1000
    await issue(w.A, 'block', fresh).done
    await w.A.port.session()?.idle()
    expect(held(w.A, fresh)).toEqual({ blocked: true, paused: false })
    const cut = w.A.port.stores.intents.get().find((i) => i.command === 'block')!.actId
    // the unblock replaces the open block when it is journaled, and is held before its act
    const g = gate()
    let first: string | null = null
    w.A.faults.hold = async (p, actId) => {
      if (p !== 'act:before' || actId === cut) return
      first ??= actId
      if (actId === first) await g.p
    }
    const h = issue(w.A, 'unblock', fresh)
    await turns(() => first !== null)
    lib.failPause = 0
    await chain()
    g.open()
    w.A.faults.hold = null
    expect(await h.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'superseded' } })
    await rest(w)
    await w.pass(70_000)
    expect(held(w.A, known)).toEqual({ blocked: true, paused: true })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('the same unblock again after the join is a gesture of its own: the one taken before is refused, the one that saw the person runs', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    expect((await issue(w.A, 'block', fresh).done).ok).toBe(true)
    await w.settle()
    const g = gate()
    let first: string | null = null
    w.A.faults.hold = async (p, actId) => {
      if (p !== 'act:before') return
      first ??= actId
      if (actId === first) await g.p
    }
    const h1 = issue(w.A, 'unblock', fresh)
    await turns(() => first !== null)
    await chain()
    const h2 = issue(w.A, 'unblock', known)
    const h3 = issue(w.A, 'unblock', fresh)
    expect(h2.actId).not.toBe(h1.actId)
    expect(h3.actId).toBe(h2.actId)
    g.open()
    w.A.faults.hold = null
    expect(await h1.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'superseded' } })
    expect((await h2.done).ok).toBe(true)
    await rest(w)
    expect(held(w.A, known)).toEqual({ blocked: false, paused: false })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('the pause of the known contact, a resume of the fresh one taken before the join and run after it: the person stays paused', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    expect((await w.A.port.trust.setPaused(known, true).done).ok).toBe(true)
    await w.settle()
    const g = gate()
    let first: string | null = null
    w.A.faults.hold = async (p, actId) => {
      if (p !== 'act:before') return
      first ??= actId
      if (actId === first) await g.p
    }
    const h = w.A.port.trust.setPaused(fresh, false)
    await turns(() => first !== null)
    await chain()
    g.open()
    w.A.faults.hold = null
    expect(await h.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'superseded' } })
    await rest(w)
    expect(held(w.A, known).paused).toBe(true)
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('unblock(known) taken and held, block(fresh) done, chained, the unblock let go: it lifts nothing of a person it never saw', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    expect((await issue(w.A, 'block', known).done).ok).toBe(true)
    await w.settle()
    const g = gate()
    let first: string | null = null
    w.A.faults.hold = async (p, actId) => {
      if (p !== 'act:before') return
      first ??= actId
      if (actId === first) await g.p
    }
    const h1 = issue(w.A, 'unblock', known)
    await turns(() => first !== null)
    expect((await issue(w.A, 'block', fresh).done).ok).toBe(true)
    await chain()
    g.open()
    w.A.faults.hold = null
    expect(await h1.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'superseded' } })
    await rest(w)
    expect(held(w.A, known)).toEqual({ blocked: true, paused: true })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)


})

// ── the class: generated runs over the ordered commands ──

/** A run: commands on one person, each under the fresh or the known id; the chaining falls before command
 *  `at`. The first command, where it comes under the fresh id before the chaining, may be left over: taken
 *  for the fresh contact, run only after the chaining (held before its journal or before its act, or cut
 *  after its journal and recovered at the next opening). Every other command before the chaining is done
 *  before the next is taken. */
interface Case { seq: Gesture[]; forms: ('fresh' | 'known')[]; at: number; left: 'none' | 'journal' | 'act' | 'crash' }

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}
const RESTRICTS: readonly Gesture[] = ['block', 'withdrawTrust']
/** The end state by the contract (CONTACT-ORDER.md "A contact joined meanwhile"). Before the chaining the two
 *  ids are two contacts, each command acts on its own, and the chaining joins them blocked where one was
 *  (Message Tasks 6030). A command left over from before the chaining, taken first, runs first once it is
 *  let go: where it restricts it acts on the person, where it lifts or grants it does nothing. The commands
 *  taken on the person then act in the order taken; trust is not given to a blocked person. */
function model(c: Case): { blocked: boolean; given: boolean } {
  const leftOver = c.left !== 'none' && c.at >= 1 && c.forms[0] === 'fresh'
  const before = { fresh: false, known: false }
  for (let i = leftOver ? 1 : 0; i < c.at; i++) before[c.forms[i]!] = c.seq[i] === 'block'
  let blocked = before.fresh || before.known
  let given = false
  const run = (g: Gesture) => {
    if (g === 'block') blocked = true
    else if (g === 'unblock') blocked = false
    else if (g === 'withdrawTrust') given = false
    else if (!blocked) given = true
  }
  if (leftOver && RESTRICTS.includes(c.seq[0]!)) run(c.seq[0]!)
  for (let i = c.at; i < c.seq.length; i++) run(c.seq[i]!)
  return { blocked, given }
}
const CASES: Case[] = (() => {
  const r = rng(563)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const out: Case[] = []
  const ALL = ['block', 'unblock', 'giveTrust', 'withdrawTrust'] as const
  for (const left of ['none', 'journal', 'act', 'crash'] as const) {
    for (let k = 0; k < 8; k++) {
      const n = 2 + Math.floor(r() * 2)
      // the chaining before all (0, only without a left-over), after the first, or after the second command
      const at = left === 'none' ? [0, 1, 2][k % 3]! : [1, 2][k % 2]!
      // before the chaining block and unblock only (trust given to a contact before it is joined is the
      // library's merge of the settings, Trust 2160, not the order of commands); a left-over is any of the four
      const seq: Gesture[] = Array.from({ length: n }, (_, i) => (i === 0 && left !== 'none' ? ALL[k % 4]! : i < at ? pick(['block', 'unblock'] as const) : pick(ALL)))
      // a left-over comes under the fresh id; behind it, before the chaining, the known id (the fresh
      // contact's section is held by the left-over)
      const forms = seq.map((_, i) => (left !== 'none' ? (i === 0 ? 'fresh' : i < at ? 'known' : pick(['fresh', 'known'] as const)) : pick(['fresh', 'known'] as const)))
      out.push({ seq, forms, at: Math.min(at, n), left })
    }
  }
  return out
})()

describe('the commands on one person across its ids, the chaining anywhere between them (generated)', () => {
  for (const c of CASES) {
    const name = `chained before #${c.at + 1}, first ${c.left === 'none' ? 'done' : c.left === 'crash' ? 'cut after its journal' : `held before its ${c.left}`}: ${c.seq.map((g, i) => `${g}(${c.forms[i]})`).join(' → ')}`
    it(`${name}: the end state by the contract, none left open`, async () => {
      const { w, fresh, known, chain } = await beforeChaining()
      const idOf = (i: number) => (c.forms[i] === 'fresh' ? fresh : known)
      const handles: IntentHandle<void>[] = []
      const g = gate()
      let first: string | null = null
      if (c.left === 'journal') {
        w.A.faults.probe = async (p, actId) => {
          if (p !== 'dedupe:before') return
          first ??= actId
          if (actId === first) await g.p
        }
      }
      if (c.left === 'act') {
        w.A.faults.hold = async (p, actId) => {
          if (p !== 'act:before') return
          first ??= actId
          if (actId === first) await g.p
        }
      }
      for (let i = 0; i < c.seq.length; i++) {
        if (i === c.at) await chain()
        if (i === 0 && c.left === 'crash') w.A.faults.killAt = 'after-journal'
        handles.push(issue(w.A, c.seq[i]!, idOf(i)))
        if (i === 0 && c.left === 'crash') {
          await handles[0]!.done
          // its recovery is held until the chaining is done (a recovery before it is the command done in time)
          const cut = handles[0]!.actId
          w.A.faults.hold = async (p, actId) => {
            if (p === 'act:before' && actId === cut) await g.p
          }
        }
        else if (i === 0 && c.left !== 'none') await turns(() => first !== null)
        // each command before the chaining is done before the next is taken
        else if (i < c.at) await handles[i]!.done
      }
      if (c.at >= c.seq.length) await chain()
      // the commands taken on the person wait behind the left-over (one section): it is let go now
      g.open()
      w.A.faults.probe = null
      w.A.faults.hold = null
      await Promise.all(handles.map((h) => h.done))
      if (c.left === 'crash') await reopen(w.A)
      await rest(w)
      await w.pass(70_000)
      expect(state(w.A, known), name).toEqual(model(c))
      // every command taken is finished (done, refused or superseded), nothing open
      expect(w.A.port.stores.intents.get().filter((i) => ['block', 'unblock', 'giveTrust', 'withdrawTrust'].includes(i.command)), name).toEqual([])
    }, 180_000)
  }
})

// ── the unordered commands whose dedupe key names a contact: one act per gesture ──

describe('what the gesture saw is what the screens showed; a record without a mark; a retry beside a running section (review of #596)', () => {
  it('both contacts blocked, the join taken over by the session but not yet published: an unblock of the fresh contact, still shown as one of two, is refused', async () => {
    const { w, fresh, known } = await beforeChaining()
    expect((await issue(w.A, 'block', fresh).done).ok).toBe(true)
    expect((await issue(w.A, 'block', known).done).ok).toBe(true)
    await w.settle()
    // the publishing waits: the holder's views are taken over by the session, the read models still show two contacts
    const g = gate()
    const session = w.A.port.session()!
    w.A.faults.hold = async (p) => {
      if (p === 'publish:before' && session.entryOf(fresh) === known) await g.p
    }
    for (let t = 0; t < 3 * 60_000 && session.entryOf(fresh) === fresh; t += CARRIER_TICK_MS) await w.passHeld(CARRIER_TICK_MS)
    expect(session.entryOf(fresh)).toBe(known)
    expect(contactsOf(w.A).map((c) => c.id).sort()).toEqual([fresh, known].sort())
    const h = issue(w.A, 'unblock', fresh)
    w.A.faults.hold = null
    g.open()
    expect(await h.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'superseded' } })
    await rest(w)
    expect(held(w.A, known)).toEqual({ blocked: true, paused: true })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('block(known) open after a failure and waiting for its next attempt, the join taken over but not yet published: an unblock of the fresh contact is refused and does not end that block, which runs after a restart', async () => {
    // the fresh contact is not blocked: only the open block of the known one stands between the person and none
    const { w, fresh, known } = await beforeChaining()
    lib.failBlock = 1000
    await issue(w.A, 'block', known).done
    await w.A.port.session()?.idle()
    expect(openOrdered(w.A)).toEqual(['block'])
    expect(held(w.A, known)).toEqual({ blocked: false, paused: false })
    const g = gate()
    const session = w.A.port.session()!
    w.A.faults.hold = async (p) => {
      if (p === 'publish:before' && session.entryOf(fresh) === known) await g.p
    }
    for (let t = 0; t < 3 * 60_000 && session.entryOf(fresh) === fresh; t += CARRIER_TICK_MS) await w.passHeld(CARRIER_TICK_MS)
    expect(session.entryOf(fresh)).toBe(known)
    expect(contactsOf(w.A).map((c) => c.id).sort()).toEqual([fresh, known].sort())
    const h = issue(w.A, 'unblock', fresh)
    g.open()
    w.A.faults.hold = null
    expect(await h.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'superseded' } })
    // the block is still owed
    expect(openOrdered(w.A)).toEqual(['block'])
    lib.failBlock = 0
    await reopen(w.A)
    await rest(w)
    await w.pass(70_000)
    expect(held(w.A, known)).toEqual({ blocked: true, paused: true })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('the other way round: block(fresh) tapped while the screen shows two and the session knows the join, open after a failure; an unblock of the known contact is refused and does not end it, and the planned recovery of the block runs it', async () => {
    const { w, fresh, known } = await beforeChaining()
    const g = gate()
    const session = w.A.port.session()!
    w.A.faults.hold = async (p) => {
      if (p === 'publish:before' && session.entryOf(fresh) === known) await g.p
    }
    for (let t = 0; t < 3 * 60_000 && session.entryOf(fresh) === fresh; t += CARRIER_TICK_MS) await w.passHeld(CARRIER_TICK_MS)
    expect(session.entryOf(fresh)).toBe(known)
    expect(contactsOf(w.A).map((c) => c.id).sort()).toEqual([fresh, known].sort())
    // the block of the fresh contact is kept under the id the session reads it as: the known one's
    lib.failBlock = 1000
    const b = issue(w.A, 'block', fresh)
    const h = issue(w.A, 'unblock', known)
    g.open()
    w.A.faults.hold = null
    await b.done
    expect(await h.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'superseded' } })
    // the block is still owed, and its recovery still planned: it runs without a new opening
    await w.A.port.session()?.idle()
    expect(openOrdered(w.A)).toEqual(['block'])
    lib.failBlock = 0
    await rest(w)
    await w.pass(70_000)
    expect(held(w.A, known)).toEqual({ blocked: true, paused: true })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('an open unblock(fresh) journaled without a mark (an earlier build), block(known) done, chained, recovered at the next opening: it lifts nothing', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    expect((await issue(w.A, 'block', fresh).done).ok).toBe(true)
    await w.settle()
    w.A.faults.killAt = 'after-journal'
    const cut = issue(w.A, 'unblock', fresh)
    await cut.done
    // as the earlier build wrote it: no mark
    const { db, record } = await journalOf(cut.actId)
    const { joined: _mark, ...bare } = record
    void _mark
    await db.write([{ store: 'intents', key: record.actId, value: bare }])
    const g = gate()
    w.A.faults.hold = async (p, actId) => {
      if (p === 'act:before' && actId === cut.actId) await g.p
    }
    expect((await issue(w.A, 'block', known).done).ok).toBe(true)
    await chain()
    g.open()
    w.A.faults.hold = null
    await reopen(w.A)
    await rest(w)
    await w.pass(70_000)
    expect(held(w.A, known)).toEqual({ blocked: true, paused: true })
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('block(fresh) and giveTrust(known) held before their acts, a retry asked for the first, chained, the first let go: the second runs once', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    const g1 = gate()
    const g2 = gate()
    const reached: string[] = []
    let first: string | null = null
    w.A.faults.hold = async (p, actId) => {
      if (p !== 'act:before') return
      reached.push(actId)
      first ??= actId
      await (actId === first ? g1.p : g2.p)
    }
    const h1 = issue(w.A, 'block', fresh)
    await turns(() => reached.length === 1)
    const h2 = issue(w.A, 'giveTrust', known)
    await turns(() => reached.length === 2)
    const retry = w.A.port.intents.retryIntent(h1.actId)
    await chain()
    g1.open()
    await h1.done
    await retry.done
    for (let i = 0; i < 200; i++) await new Promise((r) => setTimeout(r, 0))
    expect(reached.filter((a) => a === h2.actId)).toHaveLength(1)
    g2.open()
    w.A.faults.hold = null
    await h2.done
    await rest(w)
    expect(openOrdered(w.A)).toEqual([])
  }, 120_000)

  it('giveTrust(fresh) held, block(known) done, chained, let go: overtaken by the join, and that is what the handle says', async () => {
    const { w, fresh, known, chain } = await beforeChaining()
    const g = gate()
    let first: string | null = null
    w.A.faults.hold = async (p, actId) => {
      if (p !== 'act:before') return
      first ??= actId
      if (actId === first) await g.p
    }
    const h = issue(w.A, 'giveTrust', fresh)
    await turns(() => first !== null)
    expect((await issue(w.A, 'block', known).done).ok).toBe(true)
    await chain()
    g.open()
    w.A.faults.hold = null
    expect(await h.done).toMatchObject({ ok: false, error: { kind: 'refused', code: 'superseded' } })
    await rest(w)
    expect(state(w.A, known)).toEqual({ blocked: true, given: false })
  }, 120_000)
})

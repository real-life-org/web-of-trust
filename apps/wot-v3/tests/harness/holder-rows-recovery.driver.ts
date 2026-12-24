// A device whose one value is converted into rows (harness/holder-rows.ts), and two openings of it that overlap: on
// any IndexedDB, fake-indexeddb under vitest (holder-rows-unfinished.test.ts), Chromium's in the browser run
// (e2e/record-store-idb).
import { decodeState } from '@real-life/trust-protocol'
import { stateBuilder } from '@real-life/trust-protocol/testing'
import { holderOnRows, type RowsConversion } from '../../harness/holder-rows'
import { holderDbName } from '../../src/adapters/rltp'
import { keysFromRootIkm } from '../../src/adapters/rltp/keys'
import type { RecordStoreSeams } from '../../src/adapters/rltp/record-store-idb'
import { createSealer } from '../../src/adapters/rltp/sealed'
import { idbHolderStore } from '../../src/adapters/rltp/store-idb'
import { virtualClock } from '../../src/platform/fake'

const NS = 'n0123456789abcdef'
// more rows than two commits carry (RECORD_LIMITS.commitRows)
export const CONTACTS = 1000
export const COMMITS = 3

/** a device whose one value holds a state of CONTACTS contacts, and the openings of its holder on rows */
export async function device(idb: IDBFactory, keyRange: typeof IDBKeyRange) {
  const sealer = await createSealer(new Uint8Array(32).fill(7))
  const uuid = () => crypto.randomUUID()
  const one = idbHolderStore({ idb, name: holderDbName(NS), sealer, uuid, seal: { sealed: false } })
  const b = stateBuilder({ at: 1 })
  for (let i = 0; i < CONTACTS; i++) b.relationship(`r${i}`, { contactId: `c${i}`, tuples: [{ ownPairLabel: `pair/${i}`, counterpartAnchor: `did:key:z${i}`, counterpartKeyAgreement: `z6LS${i}`, rkid: `z6LSown${i}` }] })
  if (!(await one.commit(null, decodeState(b.build()))).ok) throw new Error('the one value was not written')
  one.close()
  const conversions: RowsConversion[] = []
  const open = (seams?: RecordStoreSeams, beforeClear?: () => Promise<void>) =>
    holderOnRows({ keyRange, onConversion: (c) => void conversions.push(c), ...(seams ? { seams } : {}), ...(beforeClear ? { beforeClear } : {}) }).open(
      { idb, ns: NS, oneValueName: holderDbName(NS), sealer, uuid, clock: virtualClock(0, 'UTC'), owner: () => 'in a test' },
      { keys: keysFromRootIkm(new Uint8Array(64).fill(3)) },
      {},
    )
  return { open, conversions }
}
type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof device>>['open']>>

/** what the holder shows of the stock: how many contacts, and whether the profile is the one set below */
export async function shown(o: Opened) {
  const v = await o.holder.views()
  return { contacts: new Set(v.contacts().map((c) => c.id)).size, named: JSON.stringify(v.profile()).includes('kept') }
}
export const name = async (o: Opened) => (await o.holder.setProfile({ name: 'kept' }, { actId: 'p-1', when: 1 })).ok
export const end = async (o: Opened) => {
  await o.holder.close()
  o.store.close()
}

/** a point one side comes to and waits at until the other lets it go on */
function gate() {
  let reach!: () => void
  let release!: () => void
  const reached = new Promise<void>((r) => (reach = r))
  const released = new Promise<void>((r) => (release = r))
  return { reached, release, wait: () => (reach(), released) }
}

/**
 * Opening 1 stands in its conversion, begun and not finished, when opening 2 comes. `second acts first`: opening 2
 * ends its recovery, however, before opening 1 goes on. `first finishes first`: opening 2 has seen the unfinished
 * conversion and waits before it does anything about it; opening 1 completes and a change is made on it. Then a
 * change is made on what opened, every opening closes, and the stock is opened again.
 */
export async function overlapping(idb: IDBFactory, keyRange: typeof IDBKeyRange, order: 'second acts first' | 'first finishes first') {
  const d = await device(idb, keyRange)
  const converting = gate()
  let commits = 0
  const first = d.open({ beforeTransaction: (point) => (point === 'commit' && commits++ === 1 ? converting.wait() : undefined) })
  first.catch(() => undefined)
  await converting.reached
  const clearing = gate()
  const second = d.open(undefined, order === 'first finishes first' ? clearing.wait : undefined)
  second.catch(() => undefined)
  let changed = false
  if (order === 'first finishes first') {
    await clearing.reached
    converting.release()
    changed = await name(await first)
    clearing.release()
  } else await second.catch(() => undefined)
  converting.release()
  const opened = (await Promise.allSettled([first, second])).map((r) => (r.status === 'fulfilled' ? r.value : null))
  for (const o of opened) if (o && !changed) changed = await name(o)
  for (const o of opened) if (o) await end(o)
  const third = await d.open()
  const after = await shown(third)
  await end(third)
  return { opened: opened.map((o) => o !== null), changed, after, conversions: d.conversions.length }
}

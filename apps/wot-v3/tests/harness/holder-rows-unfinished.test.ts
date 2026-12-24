// A conversion of the one value into rows (harness/holder-rows.ts) that ends at any of its commits: the library
// leaves a stock whose head says it is still being filled, which no reader opens. The next opening writes it anew
// from the one value, which is as it was; a stock whose last commit stands is complete and never written anew.
// @vitest-environment node
import { expect, it } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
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
const CONTACTS = 1000
const COMMITS = 3

type End = 'failed before writing' | 'aborted at its first write' | 'written, its answer lost'
/** ends the commit `at` (from 0) once, as `end` says; records the commits begun */
function fault(at: number, end: End) {
  const seen = { commits: 0, ended: 0 }
  let now = false
  const seams: RecordStoreSeams = {
    beforeTransaction(point) {
      if (point !== 'commit') return
      now = seen.commits++ === at && seen.ended === 0
      if (now && end === 'failed before writing') {
        seen.ended++
        throw new Error('injected: the commit failed')
      }
    },
    atWrite(w) {
      if (!now || (end === 'aborted at its first write' ? w.writes !== 0 : !w.last)) return
      now = false
      seen.ended++
      if (end === 'written, its answer lost') return w.lose()
      w.tx.abort()
      return true
    },
  }
  return { seams, seen }
}

/** a device whose one value holds a state of CONTACTS contacts, and the openings of its holder on rows */
async function device() {
  const idb = new IDBFactory() as unknown as globalThis.IDBFactory
  const sealer = await createSealer(new Uint8Array(32).fill(7))
  const uuid = () => crypto.randomUUID()
  const one = idbHolderStore({ idb, name: holderDbName(NS), sealer, uuid, seal: { sealed: false } })
  const b = stateBuilder({ at: 1 })
  for (let i = 0; i < CONTACTS; i++) b.relationship(`r${i}`, { contactId: `c${i}`, tuples: [{ ownPairLabel: `pair/${i}`, counterpartAnchor: `did:key:z${i}`, counterpartKeyAgreement: `z6LS${i}`, rkid: `z6LSown${i}` }] })
  expect((await one.commit(null, decodeState(b.build()))).ok).toBe(true)
  one.close()
  const conversions: RowsConversion[] = []
  const open = (seams?: RecordStoreSeams) =>
    holderOnRows({ keyRange: IDBKeyRange as unknown as typeof globalThis.IDBKeyRange, onConversion: (c) => void conversions.push(c), ...(seams ? { seams } : {}) }).open(
      { idb, ns: NS, oneValueName: holderDbName(NS), sealer, uuid, clock: virtualClock(0, 'UTC'), owner: () => 'in a test' },
      { keys: keysFromRootIkm(new Uint8Array(64).fill(3)) },
      {},
    )
  return { open, conversions }
}

/** what the holder shows of the stock: how many contacts, and whether the profile is the one set below */
async function shown(o: Awaited<ReturnType<Awaited<ReturnType<typeof device>>['open']>>) {
  const v = await o.holder.views()
  return { contacts: new Set(v.contacts().map((c) => c.id)).size, named: JSON.stringify(v.profile()).includes('kept') }
}
const end = async (o: Awaited<ReturnType<Awaited<ReturnType<typeof device>>['open']>>) => {
  await o.holder.close()
  o.store.close()
}

const cases = Array.from({ length: COMMITS }, (_, at) => (['failed before writing', 'aborted at its first write', 'written, its answer lost'] as const).map((how) => [at, how] as const)).flat()

it.each(cases)('the conversion ends at commit %i (%s): the next opening has the whole stock, and what is done then stays', async (at, how) => {
  const d = await device()
  const f = fault(at, how)
  await expect(d.open(f.seams)).rejects.toThrow()
  expect(f.seen).toEqual({ commits: at + 1, ended: 1 })
  expect(d.conversions).toEqual([])

  const second = await d.open()
  // the last commit written makes the stock complete, although its answer was lost: it is not written anew
  const complete = at === COMMITS - 1 && how === 'written, its answer lost'
  expect(d.conversions.map((c) => c.commits)).toEqual(complete ? [] : [COMMITS])
  expect(await shown(second)).toEqual({ contacts: CONTACTS, named: false })
  expect((await second.holder.setProfile({ name: 'kept' }, { actId: 'p-1', when: 1 })).ok).toBe(true)
  await end(second)

  // complete, with a change the one value does not have: never written anew
  const third = await d.open()
  expect(d.conversions).toHaveLength(complete ? 0 : 1)
  expect(await shown(third)).toEqual({ contacts: CONTACTS, named: true })
  await end(third)
}, 60_000)

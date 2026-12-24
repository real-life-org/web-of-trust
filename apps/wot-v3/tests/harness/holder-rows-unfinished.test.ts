// A conversion of the one value into rows (harness/holder-rows.ts) that ends at any of its commits: the library
// leaves a stock whose head says it is still being filled, which no reader opens. The next opening writes it anew
// from the one value, which is as it was; a stock whose last commit stands is complete and never written anew.
// @vitest-environment node
import { expect, it } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import type { RecordStoreSeams } from '../../src/adapters/rltp/record-store-idb'
import { COMMITS, CONTACTS, device as deviceOn, end, name, overlapping, shown } from './holder-rows-recovery.driver'

const keyRange = IDBKeyRange as unknown as typeof globalThis.IDBKeyRange
const factory = () => new IDBFactory() as unknown as globalThis.IDBFactory
const device = () => deviceOn(factory(), keyRange)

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
  expect(await name(second)).toBe(true)
  await end(second)

  // complete, with a change the one value does not have: never written anew
  const third = await d.open()
  expect(d.conversions).toHaveLength(complete ? 0 : 1)
  expect(await shown(third)).toEqual({ contacts: CONTACTS, named: true })
  await end(third)
}, 60_000)

// fake-indexeddb keeps a delete that found the database open and runs it when the last connection closes, as
// browsers do: the first sequence fails here where an opening asks for one. The Chromium run has both as well.
it.each([
  ['second acts first', [false, true]],
  ['first finishes first', [true, true]],
] as const)('an opening that finds a conversion another one is still at (%s): what is changed on the complete stock stays', async (order, opened) => {
  expect(await overlapping(factory(), keyRange, order)).toEqual({ opened, changed: true, after: { contacts: CONTACTS, named: true }, conversions: 1 })
}, 60_000)

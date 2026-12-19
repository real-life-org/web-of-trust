// The library double of the VTI mediator matrix (transport-mediator.lib.ts): the simulated chain of A's
// contacts. A view holds one commit: a chain set after the view was made leaves that view as it was and shows
// in the next view; a live contacts() read shows it at once.
import { afterEach, describe, expect, it } from 'vitest'
import { mlib, mockLib } from './transport-mediator.lib'

type Rel = { id: string; chainedFrom: string[] }
type Contact = { id: string; relationships: Rel[] }
const state = (): Contact[] => [
  { id: 'into', relationships: [{ id: 'r-into', chainedFrom: [] }] },
  { id: 'from', relationships: [{ id: 'r-from', chainedFrom: [] }] },
]
const holder = { closed: false, contacts: async () => state(), views: async () => ({ commitSeq: '7', contacts: () => state() }) }

async function holderA() {
  const lib = await mockLib((async () => ({ createHolder: async () => holder, InfraError: Error })) as never)
  mlib.tag = 'A'
  return (await lib.createHolder()) as unknown as { contacts(): Promise<Contact[]>; views(): Promise<{ commitSeq: string; contacts(): readonly Contact[] }> }
}
const placed = (cs: readonly Contact[]) => cs.map((c) => [c.id, c.relationships.map((r) => [r.id, r.chainedFrom])])

afterEach(() => {
  mlib.chain = null
  mlib.tag = null
  mlib.holders.clear()
})

describe('the matrix double keeps the simulated chain per view', () => {
  it('a chain set after a view was made shows in the next view and in a live read, not in that view', async () => {
    const A = await holderA()
    mlib.chain = null
    const before = await A.views()
    mlib.chain = { into: 'into', from: 'from' }
    const unchained = [['into', [['r-into', []]]], ['from', [['r-from', []]]]]
    const chained = [['into', [['r-into', ['r-from']]]], ['from', []]]
    expect(placed(before.contacts())).toEqual(unchained)
    expect(placed(before.contacts())).toEqual(unchained)
    expect(placed((await A.views()).contacts())).toEqual(chained)
    expect(placed(await A.contacts())).toEqual(chained)
    // and the other way: a view made under the chain keeps it after the chain is cleared
    const under = await A.views()
    mlib.chain = null
    expect(placed(under.contacts())).toEqual(chained)
    expect(placed((await A.views()).contacts())).toEqual(unchained)
  })
})

// The wire's filter: which task types the workbench's wire list shows (harness/workbench/wire-filter.ts).
import { describe, expect, it } from 'vitest'
import { shownOnWire, toggleType, wireTypes } from '../harness/workbench/wire-filter'

const wire = [{ type: 'star/0.2' }, { type: 'delivery-ack/0.1' }, { type: 'anchor-mapping/0.3' }, { type: 'delivery-ack/0.1' }, { type: 'star/0.2' }, { type: 'delivery-ack/0.1' }]

describe('the wire filter', () => {
  it('lists the types on the wire by name, each with its count', () => {
    expect(wireTypes(wire)).toEqual([
      { type: 'anchor-mapping/0.3', count: 1 },
      { type: 'delivery-ack/0.1', count: 3 },
      { type: 'star/0.2', count: 2 },
    ])
    expect(wireTypes([])).toEqual([])
  })

  it('shows everything while nothing is hidden, and the same list', () => {
    expect(shownOnWire(wire, new Set())).toBe(wire)
  })

  it('leaves out the hidden types and keeps the order of the rest', () => {
    expect(shownOnWire(wire, new Set(['delivery-ack/0.1'])).map((e) => e.type)).toEqual(['star/0.2', 'anchor-mapping/0.3', 'star/0.2'])
  })

  it('a type that is not hidden shows, also one that appears later', () => {
    const hidden = new Set(['delivery-ack/0.1'])
    expect(shownOnWire([...wire, { type: 'profile/0.1' }], hidden).at(-1)).toEqual({ type: 'profile/0.1' })
  })

  it('a toggle hides a shown type and shows a hidden one, without changing the set it was given', () => {
    const none = new Set<string>()
    const one = toggleType(none, 'star/0.2')
    expect([...one]).toEqual(['star/0.2'])
    expect(none.size).toBe(0)
    expect(toggleType(one, 'star/0.2').size).toBe(0)
  })

  it('with every type hidden nothing shows, and a type that appears afterwards does', () => {
    const all = new Set(wireTypes(wire).map((t) => t.type))
    expect(shownOnWire(wire, all)).toEqual([])
    expect(shownOnWire([{ type: 'profile/0.1' }, ...wire], all)).toEqual([{ type: 'profile/0.1' }])
  })
})

// The wire's filter (architecture §7.4): which task types the wire list shows. Pure: the list is the
// world's, the filter is the page's. A type is shown unless the person hid it, so a type that first
// appears later shows without anyone asking for it.

import type { WireEntry } from './world'

export interface WireType {
  readonly type: string
  /** entries of this type on the wire */
  readonly count: number
}

/** the task types on the wire with their counts, by name: a chip keeps its place while the list grows */
export function wireTypes(entries: readonly Pick<WireEntry, 'type'>[]): readonly WireType[] {
  const counts = new Map<string, number>()
  for (const e of entries) counts.set(e.type, (counts.get(e.type) ?? 0) + 1)
  return [...counts.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0))
}

/** the entries whose type is not hidden, in the wire's order */
export function shownOnWire<E extends Pick<WireEntry, 'type'>>(entries: readonly E[], hidden: ReadonlySet<string>): readonly E[] {
  return hidden.size === 0 ? entries : entries.filter((e) => !hidden.has(e.type))
}

/** one type switched: hidden becomes shown, shown becomes hidden */
export function toggleType(hidden: ReadonlySet<string>, type: string): ReadonlySet<string> {
  const next = new Set(hidden)
  if (!next.delete(type)) next.add(type)
  return next
}

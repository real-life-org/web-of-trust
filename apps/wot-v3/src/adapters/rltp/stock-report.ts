// The stock in numbers, for the diagnostics a person shares (architecture §2.6): the library's field
// report of the stored holder state (lib 0.52.0 `fieldReport`), as lines of text. Counts, the library's
// version, the state's format, the phase of recognition and the names of the rules the state breaks;
// never an identifier, a key, a name or a text. Zero counts of duties, pairs and violations are left out.
import { fieldReport, type FieldReport } from '@real-life/trust-protocol'

const some = (o: Readonly<Record<string, number>>): string => {
  const parts = Object.entries(o).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`)
  return parts.length > 0 ? parts.join(', ') : 'none'
}

/** the report as lines, in a fixed order */
export function stockLines(r: FieldReport): string[] {
  const c = r.counts
  return [
    `library ${r.library} · codec ${r.codec.state} (library writes ${r.codec.library}) · recognition ${r.recognition}`,
    `contacts ${c.contacts} · relationships ${c.relationships} (${c.relationshipsOfSeveral} of several tuples) · tuples ${c.tuples} · groups ${c.groups}`,
    `outbox ${c.outbox} · effects ${c.effects} · acks unsent ${c.acksUnsent} · answers due ${c.answersDue} · prompts ${c.prompts} · rotations ${c.rotations}`,
    `duties: ${some(c.duties)}`,
    ...(c.pairs ? [`pairs: ${some(c.pairs)}`] : []),
    `violations: ${some(Object.fromEntries(r.violations.map((v) => [v.invariant, v.count])))}`,
  ]
}

/** the lines for a stored state; null where the library cannot report on it */
export function stockReport(state: unknown): string[] | null {
  try {
    return stockLines(fieldReport(state as Parameters<typeof fieldReport>[0]))
  } catch {
    return null
  }
}

// The bytes the harness reports for a commit of the record store (harness/holder-rows.ts `changeSize`) are the
// bytes the library measures for it, for every kind of change and with every member a kind has. The library's own
// measure (`recordCommitMeasure`) stands in no entry of the package, so it is taken from its file.
// @vitest-environment node
import { expect, it } from 'vitest'
import type { RecordChange } from '@real-life/trust-protocol'
import { recordCommitMeasure } from '../../node_modules/@real-life/trust-protocol/dist/record-store.js'
import { changeSize } from '../../harness/holder-rows'

const put = [{ key: 'r/a', value: 'grün' }, { key: 'r/b', value: '' }]
const add = [{ key: 'a/1', value: '🌱' }]
const del = ['r/gone', 'a/0']
const changes: RecordChange[] = [
  { kind: 'create', head: 'head', lock: '{"lock":"ü"}', put, add },
  { kind: 'write', head: 'head', put, add, del },
  { kind: 'write', head: 'head', del },
  { kind: 'stage', progress: 'prögress', put, add, del },
  { kind: 'discard', progress: 'left', del },
  { kind: 'discard', progress: null, del },
  { kind: 'activate', head: 'head', lock: 'lock', put, add, del },
]

it.each(changes.map((c) => [`${c.kind}: ${Object.keys(c).slice(1).join(', ')}`, c] as const))('the bytes of a commit are the library\'s: %s', (_, change) => {
  expect(changeSize(change).bytes).toBe(recordCommitMeasure(change.kind === 'create' ? null : 'v', change).bytes)
})

it('by hand: a create with a lock, a write with deletions', () => {
  // head 4, lock 13 (ü is two bytes), rows (3 + 5) + (3 + 0), added (3 + 4)
  expect(changeSize(changes[0]!)).toEqual({ rows: 3, dels: 0, bytes: 4 + 13 + 8 + 3 + 7, chars: 4 + 4 + 0 + 2 })
  // head 4, the same rows, the deleted keys 6 + 3
  expect(changeSize(changes[1]!)).toEqual({ rows: 3, dels: 2, bytes: 4 + 8 + 3 + 7 + 9, chars: 10 })
})

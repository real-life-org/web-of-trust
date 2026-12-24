// A session on rows (harness/holder-rows.ts; harness.html?measure=gestures&holder=rows): a phone that
// met another on the one value is reopened on rows. The first opening copies the one value, the next ones open
// the rows; acts and messages work and stay, and the one value is not written any more. And the app has no way
// there: none of its sources hands the option over.
// @vitest-environment node
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { IDBKeyRange } from 'fake-indexeddb'
import { CARRIER_TICK_MS, createPerfProbe, holderDbName } from '../../src/adapters/rltp'
import { holderOnRows, holderRowsDbName, type RowsConversion } from '../../harness/holder-rows'
import { virtualClock } from '../../src/platform/fake'
import type { ContactId, ConversationKey } from '../../src/port'
import { LOOPBACK_PHRASES, loopbackDevice, meetOverCeremony, type LoopbackDevice } from '../../harness/loopback'
import { untilCalm } from '../../harness/gesture-timing'
import { DOUBLE_DID, mediatorDouble, phoneNet } from '../../harness/mediator-double'
import { sealedStateBytes } from '../../harness/stock-snapshot'

/** the one value's record as it is stored: its version, and its seal in hex (a new commit changes both) */
async function oneValueRecord(idb: globalThis.IDBFactory, name: string): Promise<{ version: string; iv: string; sha256: string }> {
  const req = <T>(r: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
  const db = await req(idb.open(name))
  try {
    const row = (await req(db.transaction('holder', 'readonly').objectStore('holder').get('state'))) as { version: string; blob: { iv: Uint8Array; ct: Uint8Array } }
    return { version: row.version, iv: Buffer.from(row.blob.iv).toString('hex'), sha256: createHash('sha256').update(row.blob.ct).digest('hex') }
  } finally {
    db.close()
  }
}

it('the first opening on rows copies the one value, the next opens the rows; what is done on rows stays, the one value is left as it was', async () => {
  const med = mediatorDouble(DOUBLE_DID, () => Date.now(), { log: false })
  const clock = virtualClock(Date.parse('2026-12-23T10:00:00Z'), 'UTC')
  const base = () => ({ carrier: { mediator: { did: med.did, net: phoneNet(med.net).net } }, clock, ceremony: 'shared-connect' as const })
  const A = await loopbackDevice({ ...base(), id: 'A', name: 'A', words: LOOPBACK_PHRASES[0], seed: 41 })
  const B = await loopbackDevice({ ...base(), id: 'B', name: 'B', words: LOOPBACK_PHRASES[1], seed: 42 })
  const settle = (...ds: LoopbackDevice[]) =>
    untilCalm(
      async () => {
        await med.settled()
        for (const d of ds) await d.port.session()?.idle()
        await new Promise((r) => setTimeout(r, 0))
      },
      () => ds.every((d) => (d.port.session()?.transportBusy() ?? 0) + (d.port.session()?.timerBusy() ?? 0) + (d.port.session()?.holderBusy() ?? 0) === 0),
      5000,
      'the phones',
    )
  const { bAtA, aAtB } = await meetOverCeremony(A, B, () => settle(A, B))
  // the relationship carries messages once each side's first document arrived, on the carrier's ticks
  for (let t = 0; t < 3; t++) {
    clock.advance(CARRIER_TICK_MS)
    await settle(A, B)
  }
  expect((await A.port.trust.send(`c:${bAtA}`, 'on the one value', 'd-1').done).ok).toBe(true)
  await settle(A, B)
  await A.port.runtime.lock('user')
  await settle(B)
  const oneValue = await sealedStateBytes(A.idb, holderDbName(A.ns))
  const record = await oneValueRecord(A.idb, holderDbName(A.ns))
  expect(record.version).toMatch(/^.{8,}$/)

  const conversions: RowsConversion[] = []
  const holderOpener = holderOnRows({ keyRange: IDBKeyRange as unknown as typeof globalThis.IDBKeyRange, onConversion: (c) => void conversions.push(c) })
  const reopen = (from: LoopbackDevice, perf = createPerfProbe()) =>
    loopbackDevice({ ...base(), id: 'A', name: 'A', words: '', seed: 41, idb: from.idb, existing: { device: from.device, entropyUsed: from.entropyUsed() }, holderOpener, perf }).then((d) => ({ d, perf }))
  const texts = (d: LoopbackDevice, id: ContactId) => {
    const c = d.port.stores.conversation(`c:${id}` as ConversationKey).get()
    return c.status === 'ready' ? c.value.items.flatMap((i) => (i.kind === 'message' ? [i.text] : [])) : c.status
  }

  const first = await reopen(A)
  await settle(first.d, B)
  expect(conversions).toHaveLength(1)
  expect(conversions[0]!.codecAfter).toBe(conversions[0]!.codecBefore)
  expect(conversions[0]!.rows).toBeGreaterThan(5)
  expect((await first.d.idb.databases()).map((d) => d.name)).toContain(holderRowsDbName(A.ns))
  expect(texts(first.d, bAtA)).toEqual(['on the one value'])
  // a minute later: messages of the same millisecond have no fixed order in the thread
  clock.advance(60_000)
  await settle(first.d, B)
  first.perf.reset()
  expect((await first.d.port.trust.giveTrust(bAtA).done).ok).toBe(true)
  expect((await first.d.port.trust.send(`c:${bAtA}`, 'on rows', 'd-2').done).ok).toBe(true)
  await settle(first.d, B)
  const n = first.perf.snapshot().counts
  expect(n['store.commit.rows']).toBeGreaterThan(0)
  // a commit writes the rows that changed, not the state
  expect(n['store.commit.bytes']! / n['store.commit']!).toBeLessThan(oneValue / 2)
  expect(texts(B, aAtB)).toEqual(['on the one value', 'on rows'])
  await first.d.port.runtime.lock('user')
  await settle(B)

  const again = await reopen(first.d)
  await settle(again.d, B)
  expect(conversions).toHaveLength(1)
  expect(texts(again.d, bAtA)).toEqual(['on the one value', 'on rows'])
  await again.d.port.runtime.lock('user')
  // the very record: a commit of the unchanged state would keep its size, not its version nor its seal
  expect(await oneValueRecord(A.idb, holderDbName(A.ns))).toEqual(record)
  await B.port.runtime.lock('user')
}, 60_000)

it('no source of the app hands a holderOpener to the port or names the holder on rows', () => {
  const root = path.resolve(__dirname, '../../src')
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f))
  expect(files.length).toBeGreaterThan(100)
  // the option travels from the port's deps to the session; no one else in src/ knows it
  expect(files.filter((f) => /holderOpener/.test(readFileSync(path.join(root, f), 'utf8'))).sort()).toEqual(['host.ts', 'index.ts', 'session.ts'].map((f) => path.join('adapters', 'rltp', f)))
  expect(files.filter((f) => /holderOnRows|createLogicalHolder/.test(readFileSync(path.join(root, f), 'utf8')))).toEqual([])
})

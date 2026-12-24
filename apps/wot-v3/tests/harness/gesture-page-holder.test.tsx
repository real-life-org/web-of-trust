// harness.html?measure=gestures&holder=one|rows from the address to the store: the page itself is rendered, and the
// commits a run made on the record store are counted, whatever the result says.
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GestureMeasure } from '../../harness/gesture-measure'
import type * as Records from '../../src/adapters/rltp/record-store-idb'

const commits = vi.hoisted(() => ({ rows: 0 }))
vi.mock('../../src/adapters/rltp/record-store-idb', async (original) => {
  const real = await original<typeof Records>()
  return {
    ...real,
    idbRecordStore: (...args: Parameters<typeof real.idbRecordStore>) => {
      const s = real.idbRecordStore(...args)
      return {
        ...s,
        async commit(...c: Parameters<typeof s.commit>) {
          const r = await s.commit(...c)
          if (r.ok) commits.rows++
          return r
        },
      }
    },
  }
})

const address = window.location.href
beforeEach(() => {
  commits.rows = 0
  // no harness-build.json here: the build is then unknown
  vi.stubGlobal('fetch', () => Promise.reject(new Error('no server')))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', address)
})

/** the page at this address, until it shows its result */
async function page(query: string): Promise<string> {
  window.history.replaceState(null, '', `/harness.html?measure=gestures&idb=fake&only=stock&peers=1&msgs=1${query}`)
  const { container } = render(<GestureMeasure />)
  await waitFor(() => expect(container.querySelector('#result, [role=alert]')).not.toBeNull(), { timeout: 30_000 })
  return container.textContent
}

it.each([
  ['holder=rows', '&holder=rows', 'rows over the IndexedDB record store (holder=rows)', true],
  ['holder=one', '&holder=one', 'the one value (holder=one)', false],
  ['no holder', '', 'the one value (holder=one)', false],
] as const)('%s in the address decides whether the run commits on the record store', async (_, query, named, onRows) => {
  expect(await page(query)).toContain(`holder of A: ${named}`)
  if (onRows) expect(commits.rows).toBeGreaterThan(0)
  else expect(commits.rows).toBe(0)
}, 40_000)

// The browser run of record-store-idb.ts in real Chromium: fake-indexeddb shows neither real
// transaction lifetimes nor durability, sizes or other tabs. The page (page.ts) is bundled with Vite's
// build API and served on a routed localhost origin (a secure context: WebCrypto works), so no web
// server and no app build is needed. Run: `pnpm exec playwright test -c playwright.record-store.config.ts`
// (WOT_CHROME_PATH for a local Chromium).
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test'
import { build } from 'vite'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { killRenderersOf, type NamedProcess } from './own-processes'

const here = path.dirname(fileURLToPath(import.meta.url))

const ORIGIN = 'http://localhost:47913'
let bundle = ''

test.beforeAll(async () => {
  const out = await build({
    configFile: false,
    root: path.resolve(here, '../..'),
    logLevel: 'warn',
    build: { write: false, minify: false, target: 'es2022', lib: { entry: path.resolve(here, 'page.ts'), formats: ['es'], fileName: 'page' } },
  })
  const first = (Array.isArray(out) ? out[0] : out) as { output: Array<{ type: string; code?: string }> }
  bundle = first.output.find((o) => o.type === 'chunk')?.code ?? ''
  expect(bundle.length).toBeGreaterThan(1000)
})

async function serve(context: BrowserContext) {
  await context.route(`${ORIGIN}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/page.js') return route.fulfill({ contentType: 'text/javascript', body: bundle })
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>loading</title><script type="module" src="/page.js"></script>' })
  })
}
async function open(context: BrowserContext): Promise<Page> {
  const page = await context.newPage()
  await page.goto(`${ORIGIN}/`)
  await expect(page).toHaveTitle('ready')
  return page
}
type Smoke = Record<string, (...a: never[]) => Promise<unknown>>
const call = <T>(page: Page, fn: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(([f, a]) => ((globalThis as unknown as { smoke: Smoke }).smoke[f as string] as (...x: unknown[]) => Promise<unknown>)(...(a as unknown[])), [fn, args] as const) as Promise<T>

test('the library contract suite against the adapter on Chromium IndexedDB', async ({ context }) => {
  test.setTimeout(600_000)
  await serve(context)
  const page = await open(context)
  const results = (await page.evaluate(() => (globalThis as unknown as { runContract: () => Promise<unknown> }).runContract())) as Array<{
    name: string
    ok: boolean
    skipped: string | null
    error: string | null
    ms: number
  }>
  for (const r of results) console.log(`${r.ok ? (r.skipped !== null ? 'SKIP' : 'ok  ') : 'FAIL'} ${String(r.ms).padStart(6)} ms  ${r.name.slice(0, 110)}${r.error ? `\n        ${r.error}` : ''}`)
  expect(results.length).toBeGreaterThan(20)
  expect(results.filter((r) => !r.ok).map((r) => r.name)).toEqual([])
  expect(results.filter((r) => r.skipped !== null).map((r) => r.name)).toEqual([])
})

test('the pages under the port on Chromium IndexedDB: the stress of split and merge, and a commit aborted at every write', async ({ context }) => {
  test.setTimeout(600_000)
  await serve(context)
  const page = await open(context)
  type Fns = { pagesStress(n: number): Promise<{ counts: number[]; rows: number }>; pagesAbort(): Promise<{ writes: number; out: { at: number; error: string; unchanged: boolean; rows: number }[] }> }
  const stress = await page.evaluate(() => (globalThis as unknown as Fns).pagesStress(14))
  console.log(`pages per round: ${stress.counts.join(', ')} (least possible 100)`)
  expect(stress.rows).toBe(1600)
  expect(Math.max(...stress.counts)).toBeLessThanOrEqual(120)
  const abort = await page.evaluate(() => (globalThis as unknown as Fns).pagesAbort())
  console.log(`aborted at ${abort.out.length} points of a commit of ${abort.writes} writes`)
  expect(abort.writes).toBeGreaterThanOrEqual(6)
  expect(abort.out).toEqual(Array.from({ length: abort.writes + 2 }, (_, at) => ({ at, error: 'failed', unchanged: true, rows: 1600 })))
})

test('smoke: pages, a compare-and-swap across two tabs, reload, 2,000 rows and 4 MiB in one commit, durability', async ({ context }) => {
  test.setTimeout(600_000)
  await serve(context)
  const p1 = await open(context)
  const created = await call<{ ms: number; value: string }>(p1, 'create')
  console.log(`create: ${created.ms} ms`)
  // four commits of 2,000 rows each (1,999 rows and the head), 100-byte values
  const w = await call<{ version: string; times: number[] }>(p1, 'writePages', created.value, 'p', 4, 1999, 100)
  console.log(`2,000-row commits (100 B values): ${w.times.join(', ')} ms`)
  const all = await call<{ conflict: boolean; count: number; pages: number[]; ordered: boolean }>(p1, 'readAll', 'p', w.version)
  console.log(`read ${all.count} rows in ${all.pages.length} pages of 500: ${all.pages.join(', ')} ms`)
  expect([all.conflict, all.count, all.ordered]).toEqual([false, 4 * 1999, true])

  // two tabs commit on the same token at once: one wins, the other conflicts and changes nothing
  const p2 = await open(context)
  for (let round = 0; round < 6; round++) {
    const head = await call<{ version: string }>(p2, 'head')
    const [x, y] = await Promise.all([call<{ ms: number; value: { ok: boolean; reason?: string } }>(p1, 'commitOn', head.version, `A${round}`), call<{ ms: number; value: { ok: boolean; reason?: string } }>(p2, 'commitOn', head.version, `B${round}`)])
    const winner = x.value.ok ? `A${round}` : `B${round}`
    const loser = x.value.ok ? `B${round}` : `A${round}`
    expect([x.value.ok, y.value.ok].filter(Boolean).length).toBe(1)
    expect((x.value.ok ? y : x).value).toEqual({ ok: false, reason: 'conflict' })
    const got = await call<{ ok: boolean; rows: Array<{ key: string; value: string }> }>(p2, 'get', ['race/x', `race/${winner}`, `race/${loser}`])
    expect(got.rows).toEqual([{ key: 'race/x', value: winner }, { key: `race/${winner}`, value: winner }])
    console.log(`round ${round}: ${winner} won (${x.ms} / ${y.ms} ms)`)
  }

  // reload: everything is read back
  const before = await call<{ version: string }>(p1, 'head')
  await p1.reload()
  await expect(p1).toHaveTitle('ready')
  expect(await call<{ version: string }>(p1, 'head')).toEqual(before)
  const again = await call<{ count: number; pages: number[] }>(p1, 'readAll', 'p')
  expect(again.count).toBe(4 * 1999)
  console.log(`after reload: ${again.count} rows, pages ${again.pages.join(', ')} ms`)

  // 4 MiB in one commit
  for (let i = 0; i < 3; i++) {
    const h = await call<{ version: string }>(p1, 'head')
    const big = await call<{ commitMs: number; readMs: number; ok: boolean }>(p1, 'fourMiB', h.version)
    expect(big.ok).toBe(true)
    console.log(`4 MiB commit: ${big.commitMs} ms, read back in one page: ${big.readMs} ms`)
  }
  const dur = await call<Record<string, number>>(p1, 'durability', 30)
  console.log(`a 1 KiB readwrite transaction, median of 30: relaxed ${dur.relaxed} ms, strict ${dur.strict} ms, default ${dur.default} ms`)
})

test('the read-ahead: a stock three times its bound, walked with and without pauses', async ({ context }) => {
  test.setTimeout(600_000)
  await serve(context)
  const page = await open(context)
  type Fn = { aheadBound(): Promise<{ n: number; bound: number; out: { pause: number; right: number; bytes: number; opened: number }[] }> }
  const r = await page.evaluate(() => (globalThis as unknown as Fn).aheadBound())
  for (const x of r.out) {
    console.log(`pause ${x.pause} ms: ${x.right} rows right, at most ${x.bytes} bytes counted, ${x.opened} pages open`)
    expect(x.right).toBe(r.n)
    expect(x.bytes).toBeLessThanOrEqual(r.bound)
  }
  // the pause lets the read-ahead reach its bound
  expect(r.out[1]!.bytes).toBeGreaterThan(r.bound / 2)
})

test('a second tab commits during a full load: every scan answers the old stock or conflicts, and conflicts once that commit had ended before it was called', async ({ context }) => {
  test.setTimeout(600_000)
  await serve(context)
  const [p1, p2] = [await open(context), await open(context)]
  let token = (await call<{ value: string }>(p1, 'create')).value
  const seen = { before: 0, conflict: 0, whole: 0 }
  for (const pause of [0, 5])
    for (const delay of [0, 2, 5, 8, 12, 16, 20, 25, 30, 40, 60, 90]) {
      token = await call<string>(p1, 'fill', token, 'w', 1900, 'A')
      const [walk, late] = await Promise.all([
        call<{ scans: { called: number; answered: number; got: string; rows: number }[]; ahead: number }>(p1, 'walk', 'w', token, pause),
        call<{ version: string; ended: number }>(p2, 'commitAfter', token, 'w', delay),
      ])
      token = late.version
      for (const [i, s] of walk.scans.entries()) {
        expect(['A', 'conflict'], `delay ${delay}, scan ${i}`).toContain(s.got)
        if (s.got === 'A') expect(s.rows).toBe(100)
        // the clocks of two tabs are one clock to a fraction of a millisecond
        if (s.called > late.ended + 1) expect(s.got, `delay ${delay}, scan ${i}, called ${s.called - late.ended} ms after the commit`).toBe('conflict')
      }
      const last = walk.scans[walk.scans.length - 1]!
      if (last.got !== 'conflict') seen.whole++
      else if (walk.ahead > 0) seen.conflict++
      else seen.before++
    }
  console.log(`loads ended whole ${seen.whole}, in a conflict with a read-ahead under way ${seen.conflict}, before one began ${seen.before}`)
  expect(seen.conflict).toBeGreaterThan(3)
})

// the harness's holder on rows (harness/holder-rows.ts): its recovery once asked the browser to delete the database,
// which then ran when the last connection closed, on a stock that was complete by then
for (const [order, opened] of [['second acts first', [false, true]], ['first finishes first', [true, true]]] as const)
  test(`an opening on rows finds the conversion another one is still at (${order}): what is changed on the complete stock stays`, async ({ context }) => {
    await serve(context)
    const page = await open(context)
    type Fn = { rowsOverlap(order: string): Promise<{ opened: boolean[]; changed: boolean; after: { contacts: number; named: boolean }; conversions: number }> }
    const r = await page.evaluate((x) => (globalThis as unknown as Fn).rowsOverlap(x), order)
    expect(r).toEqual({ opened, changed: true, after: { contacts: 1000, named: true }, conversions: 1 })
  })

/** how long a page may take to crash once told to */
const CRASH_WITHIN_MS = 10_000

/** Kills every renderer process of the context's browser; the process ids it killed. */
async function killRenderers(context: BrowserContext): Promise<number[]> {
  const browser = context.browser()
  if (!browser) throw new Error('the context has no browser to ask for its processes')
  const session = await browser.newBrowserCDPSession()
  try {
    const { processInfo } = (await session.send('SystemInfo.getProcessInfo')) as { processInfo: NamedProcess[] }
    if (!processInfo.some((p) => p.type === 'renderer')) throw new Error('the browser names no renderer process')
    return killRenderersOf(processInfo)
  } finally {
    await session.detach().catch(() => undefined)
  }
}

test('only processes of the own browser are killed', async ({ context }) => {
  await serve(context)
  const page = await open(context)
  const session = await context.browser()!.newBrowserCDPSession()
  const { processInfo } = (await session.send('SystemInfo.getProcessInfo')) as { processInfo: NamedProcess[] }
  await session.detach()
  const other = spawn('sleep', ['60'])
  try {
    const browser = processInfo.filter((p) => p.type === 'browser')
    const [self, alien] = [{ type: 'browser', id: process.ppid }, { type: 'renderer', id: other.pid! }]
    // the browser's id means something else here, as from another PID namespace
    expect(() => killRenderersOf([self, ...processInfo.filter((p) => p.type === 'renderer')])).toThrow(/no process started by this test/)
    expect(() => killRenderersOf([{ type: 'browser', id: 2 ** 30 }, alien])).toThrow(/no process started by this test/)
    expect(() => killRenderersOf([alien])).toThrow(/does not name its own process/)
    // a process of this test, but not of the browser
    expect(() => killRenderersOf([...processInfo, alien])).toThrow(/no descendants of the browser/)
    // one that is gone is no failure
    expect(killRenderersOf([...browser, { type: 'renderer', id: 2 ** 30 }])).toEqual([])
    expect(other.exitCode ?? other.signalCode).toBeNull()
    expect(await page.title()).toBe('ready')
  } finally {
    other.kill()
  }
})

test('a tab that crashes during a 4 MiB commit: a new tab reads the stock before it or after it, never a part', async ({ context }) => {
  test.setTimeout(600_000)
  await serve(context)
  type Stopped = { writes: number; completed: number }
  let stopped: (s: Stopped) => void = () => undefined
  // never answered: the page waits in it until it is killed
  await context.route(`${ORIGIN}/stopped`, (route) => stopped(route.request().postDataJSON() as Stopped))

  /** starts the commit on a new page, kills it where it stops or that many milliseconds after its start, and reads
   *  the stock on a further one */
  const crash = async (tag: string, end: { stop: (writes: number) => number | 'complete' } | { after: number }) => {
    const page = await open(context)
    const head = await call<{ kind: string; version?: string }>(page, 'head')
    const token = head.kind === 'empty' ? (await call<{ value: string }>(page, 'create')).value : (head.version as string)
    const count = await call<{ writes: number; end: string }>(page, 'countBig', token, tag)
    expect(count.end).toBe('aborted')
    const told = new Promise<Stopped>((r) => (stopped = r))
    // the page may stop before this call is answered
    const started = call(page, 'startBig', token, tag, 'stop' in end ? end.stop(count.writes) : null).catch(() => undefined)
    let at: Stopped | null = null
    if ('stop' in end) {
      at = await Promise.race([told, new Promise<null>((r) => setTimeout(() => r(null), CRASH_WITHIN_MS))])
      if (at === null) throw new Error(`${tag}: the commit did not come to where it stops within ${CRASH_WITHIN_MS} ms`)
    } else {
      await started
      await new Promise((r) => setTimeout(r, end.after))
    }
    // the page must really die: without it the commit ends as any other and the check below says nothing. The
    // wait is registered before the kill. The renderer is killed by the system (SIGKILL), as a tab is that the
    // system takes away: `Page.crash` raises a fault instead, which a machine that writes core dumps may take
    // long to end. Every renderer of the browser is killed: no other page lives in it here (the ones before
    // crashed or were closed), and the browser keeps spare renderers that cannot be told from the page's
    const crashed = page.waitForEvent('crash', { timeout: CRASH_WITHIN_MS })
    crashed.catch(() => undefined)
    const killed = await killRenderers(context)
    await crashed.catch((e: unknown) => {
      throw new Error(`${tag}: the page did not crash within ${CRASH_WITHIN_MS} ms (renderers killed: ${killed.join(', ') || 'none'})`, { cause: e })
    })
    await started
    const fresh = await open(context)
    const after = await call<{ version: string; head: string }>(fresh, 'head')
    const rows = await call<{ ok: boolean; rows: Array<{ key: string; value: string }> }>(fresh, 'get', Array.from({ length: 16 }, (_, i) => `crash/${tag}/${String(i).padStart(2, '0')}`))
    const written = after.version !== token
    // all of it exactly when the token moved, none of it otherwise
    expect([written && after.head, rows.rows.length], tag).toEqual(written ? [`h-crash-${tag}`, 16] : [false, 0])
    await fresh.close()
    return { at, writes: count.writes, written }
  }
  const seen: string[] = []

  // inside the transaction: the page has placed a write and not yet the last, and stands still until it is dead
  const inside: [string, (n: number) => number][] = [['after-the-first-write', () => 1], ['midway', (n) => Math.floor(n / 2)], ['before-the-last-write', (n) => n - 1]]
  for (const [tag, stop] of inside) {
    const r = await crash(tag, { stop })
    seen.push(`${tag} (${r.at?.writes} of ${r.writes}): ${r.written ? 'written' : 'not written'}`)
    expect(r.writes).toBeGreaterThan(3)
    expect(r.at, `${tag}: the kill fell inside the transaction`).toEqual({ writes: stop(r.writes), completed: 0 })
    expect(r.written, tag).toBe(false)
  }
  // the commit's transaction is complete, and the adapter has not heard of it: everything stands
  const whole = await crash('at-complete', { stop: () => 'complete' })
  seen.push(`at-complete: ${whole.written ? 'written' : 'not written'}`)
  expect(whole.at).toEqual({ writes: whole.writes, completed: 1 })
  expect(whole.written).toBe(true)
  // and anywhere, by time: while it prepares, in the transaction, while the browser makes it durable, after it
  for (const delay of [0, 10, 40, 160]) {
    const r = await crash(`d${delay}`, { after: delay })
    seen.push(`${delay} ms: ${r.written ? 'written' : 'not written'}`)
  }
  console.log(`crash during the commit: ${seen.join('; ')}`)
})

// Durability needs a profile on a real disk: Playwright's own profile lives in /tmp, which is often a
// tmpfs where a flush costs nothing. WOT_RS_PROFILE_DIR names an empty directory on the disk to measure.
test('durability on a profile on disk: strict, relaxed and default, and a 2,000-row commit', async () => {
  test.skip(!process.env.WOT_RS_PROFILE_DIR, 'WOT_RS_PROFILE_DIR not set')
  test.setTimeout(600_000)
  const exe = process.env.WOT_CHROME_PATH
  const context = await chromium.launchPersistentContext(process.env.WOT_RS_PROFILE_DIR as string, exe ? { executablePath: exe } : {})
  try {
    await serve(context)
    const page = await open(context)
    const dur = await call<Record<string, number>>(page, 'durability', 30)
    console.log(`on disk, a 1 KiB readwrite transaction, median of 30: relaxed ${dur.relaxed} ms, strict ${dur.strict} ms, default ${dur.default} ms`)
    const h = await call<{ kind: string; version?: string }>(page, 'head')
    const token = h.kind === 'empty' ? (await call<{ value: string }>(page, 'create')).value : (h.version as string)
    const w = await call<{ version: string; times: number[] }>(page, 'writePages', token, `disk${Date.now()}`, 3, 1999, 100)
    console.log(`on disk, 2,000-row commits (strict): ${w.times.join(', ')} ms`)
    const big = await call<{ commitMs: number; readMs: number; ok: boolean }>(page, 'fourMiB', w.version)
    expect(big.ok).toBe(true)
    console.log(`on disk, 4 MiB commit (strict): ${big.commitMs} ms, read back: ${big.readMs} ms`)
  } finally {
    await context.close()
  }
})

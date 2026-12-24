#!/usr/bin/env node
// Driver of the gesture measurement (harness.html?measure=gestures, harness/gesture-measure.tsx) in headless
// Chromium, for stocks too large to build by hand: one page, long timeouts, progress every 30 s.
//
//   build: the page builds the stock (peers/msgs/pending), hands it over as a snapshot, which is written to
//          --snapshot, and then measures on it (a direct measurement); the result text goes to --result
//   load:  the page restores the snapshot from --snapshot (no build) and measures; result to --result
//   grow:  the page restores --snapshot, A meets more phones until --peers contacts, the grown stock is written
//          to --out (a build in several sessions, each saved), then it measures; result to --result
//   --only-stock: no gestures; the stock is built, grown or restored, saved when the mode saves, checked and
//          A opened cold (a long build on a machine not idle enough to measure on)
//
// Usage (a server of the harness target must be running: `VITE_TARGET=harness npx vite --port <port>`, or for
// a run of hours a build, `pnpm build:harness`, then `VITE_TARGET=harness npx vite preview --outDir dist-harness
// --port <port>`):
//   node scripts/measure-gestures.mjs build --url http://localhost:<port> --peers 100 --msgs 5 --pending 5 \
//        --snapshot <file.ndjson> --result <file.txt> [--idb real|fake] [--reads memory|row] [--holder one|rows] [--only-stock]
//   node scripts/measure-gestures.mjs load --url http://localhost:<port> --snapshot <file.ndjson> \
//        --result <file.txt> [--name <shown in the result>]
//   node scripts/measure-gestures.mjs grow --url http://localhost:<port> --snapshot <in.ndjson> --peers 300 \
//        --out <out.ndjson> --result <file.txt>
//   env WOT_CHROME_PATH=<chromium binary> (otherwise Playwright's own Chromium); WOT_HEAP_MB (default 8192)
//   for the tab's JavaScript heap limit
//
// The app commit and library version the snapshot and the result name are the served build's
// (harness-build.json), not this checkout's. A snapshot is written to a file of this process next to its place
// and renamed into it only once complete: an existing snapshot there stays as it was when the run fails.
// The result file always describes this run: the result, or why it failed.
import { createReadStream, createWriteStream, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { chromium } from '@playwright/test'

const [mode, ...rest] = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : fallback
}
const usage = (msg) => {
  console.error(msg)
  process.exit(2)
}
if (mode !== 'build' && mode !== 'load' && mode !== 'grow') usage('usage: measure-gestures.mjs build|load|grow --url <server> --snapshot <file> --result <file> … (see the head of this file)')
const url = opt('url')
const snapshot = opt('snapshot')
/** where a snapshot the page hands out is written: the input's place for a build, --out when growing */
const outFile = mode === 'grow' ? opt('out') : snapshot
if (mode === 'grow' && (!outFile || !opt('peers'))) usage('grow needs --peers <n> and --out <file>')
const resultFile = opt('result')
if (!url || !snapshot || !resultFile) usage('--url, --snapshot and --result are needed')

const q = new URLSearchParams({ measure: 'gestures' })
for (const k of ['idb', 'reads', 'holder']) if (opt(k) !== undefined) q.set(k, opt(k))
if (rest.includes('--only-stock')) q.set('only', 'stock')
if (mode === 'build') {
  for (const k of ['peers', 'msgs', 'pending']) if (opt(k)) q.set(k, opt(k))
  q.set('save', '1')
} else {
  // an empty name would ask for no snapshot at all: the file's name instead
  q.set('stock', opt('name') || basename(snapshot))
  if (mode === 'grow') {
    q.set('grow', opt('peers'))
    q.set('save', '1')
  }
}

const t0 = Date.now()
const stamp = () => `${((Date.now() - t0) / 60000).toFixed(1)} min`
const log = (s) => console.log(`[${new Date().toISOString().slice(11, 19)} +${stamp()}] ${s}`)

let browser = null
/** the result file describes this run; the browser closes whatever happened */
const finish = async (code, text) => {
  try {
    writeFileSync(resultFile, text)
    log(code === 0 ? `result written to ${resultFile}` : `failed; reason written to ${resultFile}`)
  } catch (e) {
    console.error(`the result could not be written to ${resultFile}: ${e.message}\n${text}`)
    code = code || 1
  }
  await browser?.close().catch(() => undefined)
  process.exit(code)
}

/** Writes the lines `next` gives to `file`, through a file of this process renamed into place once complete;
 *  an error of the stream (open, write, close) rejects, and the partial file is removed. */
async function writeLines(file, next) {
  const part = `${file}.${process.pid}.part`
  const out = createWriteStream(part)
  let failed = null
  const failure = new Promise((_, reject) => out.once('error', (e) => reject((failed = e))))
  failure.catch(() => undefined)
  let lines = 0
  let chars = 0
  try {
    for (;;) {
      if (failed) throw failed
      const line = await next()
      if (line === null) break
      if (!out.write(`${line}\n`)) await Promise.race([new Promise((r) => out.once('drain', r)), failure])
      lines++
      chars += line.length
    }
    await Promise.race([new Promise((r, j) => out.end((e) => (e ? j(e) : r()))), failure])
    renameSync(part, file)
    return { lines, chars }
  } catch (e) {
    out.destroy()
    rmSync(part, { force: true })
    throw e
  }
}

try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.WOT_CHROME_PATH ? { executablePath: process.env.WOT_CHROME_PATH } : {}),
    // a build of hundreds of contacts keeps every phone in one tab: room for its heap; and no throttling of
    // timers in a page Chromium might consider in the background
    args: [`--js-flags=--max-old-space-size=${process.env.WOT_HEAP_MB ?? 8192}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  })
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(0)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Performance.enable')
  let crashed = null
  page.on('crash', () => (crashed = 'the tab crashed (out of memory?)'))
  page.on('pageerror', (e) => log(`page error: ${e.message}`))

  const served = await page.request.get(`${url}/harness-build.json`).then(
    async (r) => (r.ok() ? JSON.stringify(await r.json()) : 'unknown (no harness-build.json)'),
    () => 'unknown',
  )
  log(`${mode}: ${url}/harness.html?${q} (served build: ${served})`)
  await page.goto(`${url}/harness.html?${q}`)
  // a reload starts the run over and loses what it built: the dev server's hot reload does that when a file
  // of the app changes while the run lasts. Ended instead of measuring a run other than the one asked for
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame())
      crashed =
        'the page reloaded during the run (a file the dev server serves changed?): its stock is lost; do not edit the checkout while a run lasts, or serve a build (`pnpm build:harness`, then `VITE_TARGET=harness npx vite preview --outDir dist-harness --port <port>`)'
  })

  const status = () =>
    page.evaluate(() => ({
      running: document.querySelector('[role=status]')?.textContent ?? null,
      failed: document.querySelector('[role=alert]')?.textContent ?? null,
      result: document.querySelector('#result')?.textContent ?? null,
      out: Boolean(window.__wotStockOut),
      in: Boolean(window.__wotStockIn),
    }))
  const heap = async () => {
    const m = (await cdp.send('Performance.getMetrics')).metrics
    const v = (n) => m.find((x) => x.name === n)?.value ?? 0
    return `heap ${Math.round(v('JSHeapUsedSize') / 2 ** 20)} of ${Math.round(v('JSHeapTotalSize') / 2 ** 20)} MB`
  }
  let lastProgress = 0
  const progress = async (s) => {
    if (Date.now() - lastProgress < 30_000) return
    lastProgress = Date.now()
    log(`${s.running ?? ''} (${await heap().catch(() => 'heap ?')})`)
  }

  let handedOut = false
  let handedIn = false
  for (;;) {
    if (crashed) await finish(1, `Failed: ${crashed}\n`)
    const s = await status()
    if (s.result) await finish(0, s.result)
    if (s.failed) await finish(1, `${s.failed}\n`)
    if (!handedOut && s.out) {
      handedOut = true
      log('reading the snapshot')
      const { lines, chars } = await writeLines(outFile, () => page.evaluate(() => window.__wotStockOut.next()))
      await page.evaluate(() => window.__wotStockOut.done())
      log(`snapshot written to ${outFile}: ${lines} lines, ${Math.round(chars / 2 ** 20)} MB`)
    }
    if (!handedIn && s.in) {
      handedIn = true
      log(`handing over ${snapshot}`)
      const rl = createInterface({ input: createReadStream(snapshot), crlfDelay: Infinity })
      let lines = 0
      try {
        for await (const line of rl) {
          if (line === '') continue
          await page.evaluate((l) => window.__wotStockIn.push(l), line)
          lines++
        }
        await page.evaluate(() => window.__wotStockIn.end())
        log(`${lines} lines handed over`)
      } catch (e) {
        // the page names why in its alert; a line it refused rejected the push, a file that cannot be read
        // ends the page's wait here
        log(`the snapshot stopped at line ${lines + 1}: ${e.message.split('\n')[0]}`)
        rl.close()
        await page.evaluate((r) => window.__wotStockIn?.fail(r), `the driver could not hand over line ${lines + 1}: ${e.message.split('\n')[0]}`).catch(() => undefined)
      }
    }
    await progress(s)
    await new Promise((r) => setTimeout(r, 1000))
  }
} catch (e) {
  await finish(1, `Failed: the driver: ${e instanceof Error ? e.message : String(e)}\n`)
}

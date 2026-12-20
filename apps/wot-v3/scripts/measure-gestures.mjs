#!/usr/bin/env node
// Driver of the gesture measurement (harness.html?measure=gestures, harness/gesture-measure.tsx) in headless
// Chromium, for stocks too large to build by hand: one page, long timeouts, progress every 30 s.
//
//   build: the page builds the stock (peers/msgs/pending), hands it over as a snapshot, which is written to
//          --snapshot, and then measures on it (a direct measurement); the result text goes to --result
//   load:  the page restores the snapshot from --snapshot (no build) and measures; result to --result
//   grow:  the page restores --snapshot, A meets more phones until --peers contacts, the grown stock is written
//          to --out (a build in several sessions, each saved), then it measures; result to --result
//
// Usage (a dev server of the harness target must be running, `VITE_TARGET=harness npx vite --port <port>`):
//   node scripts/measure-gestures.mjs build --url http://localhost:<port> --peers 100 --msgs 5 --pending 5 \
//        --snapshot <file.ndjson> --result <file.txt> [--idb real|fake] [--reads memory|row]
//   node scripts/measure-gestures.mjs load --url http://localhost:<port> --snapshot <file.ndjson> \
//        --result <file.txt> [--name <shown in the result>]
//   node scripts/measure-gestures.mjs grow --url http://localhost:<port> --snapshot <in.ndjson> --peers 300 \
//        --out <out.ndjson> --result <file.txt>
//   env WOT_CHROME_PATH=<chromium binary> (otherwise Playwright's own Chromium); WOT_HEAP_MB (default 8192)
//   for the tab's JavaScript heap limit
//
// The snapshot is NDJSON (harness/stock-snapshot.ts); it is written to <file>.part and renamed once complete.
import { execFileSync } from 'node:child_process'
import { createReadStream, createWriteStream, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const app = join(dirname(fileURLToPath(import.meta.url)), '..')
const [mode, ...rest] = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : fallback
}
const fail = (msg) => {
  console.error(msg)
  process.exit(2)
}
if (mode !== 'build' && mode !== 'load' && mode !== 'grow') fail('usage: measure-gestures.mjs build|load --url <dev server> --snapshot <file> --result <file> … (see the head of this file)')
const url = opt('url')
const snapshot = opt('snapshot')
/** where a snapshot the page hands out is written: the input's place for a build, --out when growing */
const outFile = mode === 'grow' ? opt('out') : snapshot
if (mode === 'grow' && (!outFile || !opt('peers'))) fail('grow needs --peers <n> and --out <file>')
const resultFile = opt('result')
if (!url || !snapshot || !resultFile) fail('--url, --snapshot and --result are needed')

const commit = (() => {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: app }).toString().trim()
    const dirty = execFileSync('git', ['status', '--porcelain', '--', '.'], { cwd: app }).toString().trim() !== ''
    return dirty ? `${sha}+changes` : sha
  } catch {
    return 'unknown'
  }
})()
const lib = JSON.parse(readFileSync(join(app, 'node_modules/@real-life/trust-protocol/package.json'), 'utf8')).version

const q = new URLSearchParams({ measure: 'gestures', build: commit, lib })
for (const k of ['idb', 'reads']) if (opt(k)) q.set(k, opt(k))
if (mode === 'build') {
  for (const k of ['peers', 'msgs', 'pending']) if (opt(k)) q.set(k, opt(k))
  q.set('save', '1')
} else {
  q.set('stock', opt('name', basename(snapshot)))
  if (mode === 'grow') {
    q.set('grow', opt('peers'))
    q.set('save', '1')
  }
}

const t0 = Date.now()
const stamp = () => `${((Date.now() - t0) / 60000).toFixed(1)} min`
const log = (s) => console.log(`[${new Date().toISOString().slice(11, 19)} +${stamp()}] ${s}`)

const browser = await chromium.launch({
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

const finish = async (code, text) => {
  writeFileSync(resultFile, text)
  log(code === 0 ? `result written to ${resultFile}` : `failed; reason written to ${resultFile}`)
  await browser.close()
  process.exit(code)
}

log(`${mode}: ${url}/harness.html?${q}`)
await page.goto(`${url}/harness.html?${q}`)
// a reload starts the run over and loses what it built: the dev server's hot reload does that when a file
// of the app changes while the run lasts. Ended instead of measuring a run other than the one asked for
page.on('framenavigated', (f) => {
  if (f === page.mainFrame()) crashed = 'the page reloaded during the run (a file the dev server serves changed?): its stock is lost; do not edit the checkout while a run lasts, or serve a build (`pnpm build:harness`, then `npx vite preview --outDir dist-harness`)'
})
let handedOut = false
let handedIn = false
for (;;) {
  if (crashed) await finish(1, `Failed: ${crashed}\n`)
  const s = await status().catch((e) => ({ failed: `the page did not answer: ${e.message}` }))
  if (s.result) await finish(0, s.result)
  if (s.failed) await finish(1, `${s.failed}\n`)
  if (!handedOut && s.out) {
    handedOut = true
    log('reading the snapshot')
    const part = `${outFile}.part`
    const out = createWriteStream(part)
    let lines = 0
    let chars = 0
    for (;;) {
      const line = await page.evaluate(() => window.__wotStockOut.next())
      if (line === null) break
      if (!out.write(`${line}\n`)) await new Promise((r) => out.once('drain', r))
      lines++
      chars += line.length
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())))
    renameSync(part, outFile)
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
    } catch (e) {
      // the page names why in its alert; a line it refused rejected the push
      log(`the page refused line ${lines + 1}: ${e.message.split('\n')[0]}`)
      await page.evaluate((r) => window.__wotStockIn?.fail(r), String(e.message)).catch(() => undefined)
    }
    log(`${lines} lines handed over`)
  }
  await progress(s)
  await new Promise((r) => setTimeout(r, 1000))
}
